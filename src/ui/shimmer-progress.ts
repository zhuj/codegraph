import { createProgressActivity, beginActivityPhase, stopProgressActivity, activityEpoch, type ProgressActivity } from '../progress-activity';
import { Worker } from 'worker_threads';
import * as path from 'path';
import { ansiColorsEnabled } from './color';
import { getGlyphs } from './glyphs';
import { ShimmerState, type ShimmerSnapshot } from './shimmer-state';
import { workerStarted, terminateOnceStarted } from '../worker-teardown';
import type { ShimmerMainMessage } from './types';

const PHASE_NAMES: Record<string, string> = {
  scanning: 'Scanning files',
  parsing: 'Parsing code',
  storing: 'Storing data',
  resolving: 'Resolving refs',
  'rebuilding-indexes': 'Rebuilding database indexes',
  'resolving-deferred': 'Resolving deferred links',
  finalizing: 'Finalizing database',
  linking: 'Linking dynamic dispatch',
  'publishing-links': 'Publishing synthesized edges',
};

export interface IndexProgress {
  phase: string;
  current: number;
  total: number;
  readonly detail?: string;
  readonly completed?: boolean;
}

interface PhaseSummary extends ShimmerSnapshot {
  /** A completed row stage is not necessarily a committed publication. */
  publicationComplete?: boolean;
}

export interface ShimmerProgress {
  activity?: ProgressActivity;
  onProgress: (progress: IndexProgress) => void;
  stop: () => Promise<void>;
}

function phaseDetail(progress: IndexProgress): string | undefined {
  return progress.phase === 'linking' || progress.phase === 'publishing-links' ? progress.detail?.trim() : undefined;
}

/** Round down so an unfinished count cannot display 100%. */
function progressPercent(progress: IndexProgress): number {
  return Math.max(0, Math.min(100, Math.floor((progress.current / progress.total) * 100)));
}

function phaseLabel(phase: string, detail?: string): string {
  const name = PHASE_NAMES[phase] || phase;
  return detail ? `${name}: ${detail}` : name;
}

export function createShimmerProgress(root: string = process.cwd(), timestamps = false): ShimmerProgress {
  // Piped/redirected stdout: `\r`-rewriting animation frames are garbage in a
  // log file — emit plain progress lines instead (#1281).
  if (timestamps || process.stdout.isTTY !== true) {
    return createPlainProgress(timestamps);
  }

  const activity = createProgressActivity(root);
  const useColor = ansiColorsEnabled();
  const G = getGlyphs();
  const DM = useColor ? '\x1b[2m' : '';
  const GRN = useColor ? '\x1b[32m' : '';
  const RST = useColor ? '\x1b[0m' : '';

  let lastPhase = '';
  let latest: PhaseSummary | undefined;
  const completed: PhaseSummary[] = [];
  const state = new ShimmerState();
  let stopping: Promise<void> | undefined;

  // Phase transitions only queue summaries. Flush once, after the animation
  // stops, so processing never triggers terminal output. Keep persistent text
  // on the main thread's Windows-aware stdout path (#398 / #168).
  const printCompletedPhases = (): void => {
    if (latest) completed.push(latest);
    latest = undefined;
    if (!completed.length) return;
    const lines = completed.map(({ phaseName, percent, count, publicationComplete }) => {
      if (publicationComplete === false) {
        return `${DM}${G.rail}  ${G.info}${RST} ${phaseName} ${G.dash} incomplete\n`;
      }
      const detail = publicationComplete === true || percent >= 0 ? ` ${G.dash} done`
        : count > 0 ? ` ${G.dash} ${count.toLocaleString()} found` : '';
      return `${DM}${G.rail}${RST}  ${GRN}${G.phaseDone}${RST} ${phaseName}${detail}\n`;
    });
    process.stdout.write(`\r\x1b[K${lines.join('')}`);
    completed.length = 0;
  };

  const workerPath = path.join(__dirname, 'shimmer-worker.js');
  const worker = new Worker(workerPath, {
    // colors:false keeps the animation (still an interactive TTY) but drops
    // the ANSI color codes, honoring NO_COLOR / --no-color (#1281).
    workerData: {
      startTime: Date.now(), colors: useColor, activity,
      progress: state.buffer, columns: process.stdout.columns || 100,
    },
  });
  const started = workerStarted(worker);

  const onResize = (): void => worker.postMessage({ type: 'resize', columns: process.stdout.columns || 100 });
  process.stdout.on('resize', onResize);
  return {
    activity,
    onProgress(progress: IndexProgress) {
      if (stopping) return;
      const phaseChanged = progress.phase !== lastPhase;
      if (phaseChanged) {
        if (latest) completed.push(latest);
        beginActivityPhase(activity);
      }
      lastPhase = progress.phase;

      let percent = -1;
      let count = 0;
      if (progress.total > 0) {
        percent = progress.phase === 'publishing-links'
          ? progressPercent(progress)
          : Math.round((progress.current / progress.total) * 100);
      } else if (progress.current > 0) {
        count = progress.current;
      }
      latest = {
        epoch: activityEpoch(activity),
        phaseName: phaseLabel(progress.phase),
        percent,
        count,
        ...(progress.phase === 'publishing-links' ? { publicationComplete: progress.completed === true } : {}),
      };
      // Retain even the last update in a burst. Only the animation clock reads
      // this slot: no progress messages, timers, stdout writes or dropped tail.
      const detail = phaseDetail(progress);
      state.update(detail ? { ...latest, phaseName: phaseLabel(progress.phase, detail) } : latest);
    },

    stop() {
      if (stopping) return stopping;
      stopProgressActivity(activity);
      process.stdout.off('resize', onResize);
      stopping = new Promise<void>((resolve) => {
        let settled = false;
        const finish = (): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timeout);
          worker.off('message', onMessage);
          void terminateOnceStarted(worker, started).then(() => {
            // The worker can no longer race these persistent completion lines.
            printCompletedPhases();
            resolve();
          });
        };

        const timeout = setTimeout(finish, 2000);

        const onMessage = (msg: ShimmerMainMessage): void => {
          if (msg.type === 'stopped') finish();
        };
        worker.on('message', onMessage);

        worker.postMessage({ type: 'stop' });
      });
      return stopping;
    },
  };
}

/**
 * Non-TTY fallback: one plain line per phase plus changes in linking detail.
 * Publication reports row counts; timestamped logs also show other measured
 * phases. Emit counts at the first event and at ten-percent milestones.
 * Completion details (counts, timings) are printed by the caller's result
 * summary. No rewrites or ANSI.
 */
function createPlainProgress(timestamps: boolean): ShimmerProgress {
  let lastPhase = '';
  let lastDetail: string | undefined;
  let lastPercent = -1;
  let lastTotal = 0;

  return {
    onProgress(progress: IndexProgress) {
      const detail = phaseDetail(progress);
      const phaseChanged = progress.phase !== lastPhase;
      const detailChanged = !!detail && detail !== lastDetail;
      const publication = progress.phase === 'publishing-links';
      const stageChanged = phaseChanged || (publication && (detailChanged || progress.total !== lastTotal));
      if (stageChanged || progress.total <= 0) lastPercent = -1;
      const percent = (publication || timestamps) && progress.total > 0 ? progressPercent(progress) : -1;
      const milestone = Math.floor(percent / 10) > Math.floor(lastPercent / 10);
      if (!stageChanged && !detailChanged && !milestone) return;
      lastPhase = progress.phase;
      lastDetail = detail;
      lastTotal = progress.total;
      const label = phaseLabel(progress.phase, detail);
      if (milestone) {
        lastPercent = percent;
        if (publication) {
          process.stdout.write(`${label} ${progress.current.toLocaleString()}/${progress.total.toLocaleString()} rows (${percent}%)...\n`);
          return;
        }
        // A linking detail names the active pass, not the scope of its counts.
        const scope = progress.phase === 'linking' ? ' of linking' : '';
        process.stdout.write(`${label}... (${percent}%${scope})\n`);
      } else {
        process.stdout.write(`${label}...\n`);
      }
    },

    stop() {
      return Promise.resolve();
    },
  };
}
