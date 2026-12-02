import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseConnection } from '../src/db';
import { QueryBuilder } from '../src/db/queries';
import { createResolver } from '../src/resolution';
import { SYNTH_PASSES, synthesizeCallbackEdges } from '../src/resolution/callback-synthesizer';
import { SynthesisStage, type SynthesisPublishProgress } from '../src/db/synthesis-stage';

describe('synthesis timings', () => {
  let dir: string;
  let db: DatabaseConnection;
  let queries: QueryBuilder;
  let now: number;
  let logs: string[];

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-synth-timings-'));
    db = DatabaseConnection.initialize(path.join(dir, 'index.db'));
    queries = new QueryBuilder(db.getDb());
    now = 1_000;
    logs = [];
    vi.stubEnv('CODEGRAPH_SYNTH_TIMINGS', 'all');
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    vi.spyOn(console, 'error').mockImplementation((message) => logs.push(String(message)));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('does not report a synthesis total when the batch skips synthesis', async () => {
    const resolver = createResolver(dir, queries);

    const result = await resolver.resolveAndPersistBatched(undefined, 5, undefined, undefined, false);

    expect(result.stats.byMethod).not.toHaveProperty('callback-synthesis');
    expect(logs.filter((line) => line.startsWith('[phase-timing] callback-synthesis:'))).toEqual([]);
  });

  it('reports the full-index synthesis total when the batch runs synthesis', async () => {
    const resolver = createResolver(dir, queries);

    const result = await resolver.resolveAndPersistBatched(undefined, 5, () => { now += 1; });

    expect(result.stats.byMethod).toHaveProperty('callback-synthesis', 0);
    expect(logs.filter((line) => line.startsWith('[phase-timing] callback-synthesis:')))
      .toEqual([expect.stringMatching(/^\[phase-timing\] callback-synthesis: [1-9]\d*ms$/)]);
  });

  it('includes sync publication in the total and reports its duration separately', async () => {
    const resolver = createResolver(dir, queries);
    vi.stubEnv('CODEGRAPH_SYNTH_TIMINGS', '1');
    const observed: string[] = [];
    const publication: SynthesisPublishProgress[] = [];
    const publish = SynthesisStage.prototype.publish;
    vi.spyOn(SynthesisStage.prototype, 'publish').mockImplementation(function (this: SynthesisStage, backpressure, onProgress) {
      observed.push('publish');
      return publish.call(this, backpressure, onProgress);
    });

    await resolver.refreshSynthesis(db.getPath(), (done) => { if (done === 0) now += 7; }, () => {
      now += 13;
      return Promise.resolve();
    }, {
      reuseRegistryInputs: false,
      onPublish: () => observed.push('progress'),
      onPublishProgress: (progress) => {
        expect(observed).toEqual(['progress', 'publish']);
        publication.push(progress);
      },
    });

    expect(observed).toEqual(['progress', 'publish']);
    expect(publication.find(({ stage }) => stage === 'committing')).toMatchObject({ current: 0, total: 0 });
    expect(publication.at(-1)?.stage).toBe('complete');
    expect(logs.filter((line) => line.startsWith('[phase-timing] callback-synthesis'))).toEqual([
      '[phase-timing] callback-synthesis-publish: 26ms',
      '[phase-timing] callback-synthesis: 33ms',
    ]);
    expect(logs.filter((line) => line.startsWith('[synth-publish-timing]'))).toEqual([
      '[synth-publish-timing] waiting: 13ms',
      '[synth-publish-timing] preparing: 0ms',
      '[synth-publish-timing] comparing: 0ms',
      '[synth-publish-timing] inserting: 0ms',
      '[synth-publish-timing] inputs: 0ms',
      '[synth-publish-timing] committing: 0ms',
      '[synth-publish-timing] checkpointing: 13ms',
    ]);
  });

  it('reports a heavy pass before it starts without counting the staged graph', async () => {
    const ctx = createResolver(dir, queries).getResolutionContext();
    vi.spyOn(queries, 'getDistinctFileLanguages').mockReturnValue(new Set(['java', 'cpp']));
    const count = vi.spyOn(queries, 'getNodeAndEdgeCount');
    let active: string | undefined;
    const seenAtStart: Array<string | undefined> = [];
    for (const name of ['ifaceEdges', 'cFnPtrEdges']) {
      const pass = SYNTH_PASSES.find((entry) => entry.name === name);
      if (!pass) throw new Error(`Missing pass ${name}`);
      vi.spyOn(pass, 'run').mockImplementation(async () => {
        seenAtStart.push(active);
        return [];
      });
    }

    await synthesizeCallbackEdges(queries, ctx, (_done, _total, detail) => { active = detail; });

    expect(seenAtStart).toEqual(['Linking interface dispatch', 'Linking C/C++ function pointers']);
    expect(count).not.toHaveBeenCalled();
  });

  it('measures pooled passes and input collection independently of merge and insertion', async () => {
    const ctx = createResolver(dir, queries).getResolutionContext();
    vi.spyOn(queries, 'getDistinctFileLanguages').mockReturnValue(new Set(['typescript']));
    const graphCount = vi.spyOn(queries, 'getNodeAndEdgeCount');
    const files = Array.from({ length: 80 }, (_, i) => `file${i}.ts`);
    vi.spyOn(ctx, 'getAllFiles').mockReturnValue(files);
    vi.spyOn(ctx, 'readFile').mockImplementation(() => { now += 1; return null; });
    queries.insertNodes(['a', 'b'].map(id => ({
      id, name: id, qualifiedName: id, kind: 'function', language: 'typescript', filePath: `${id}.ts`,
      startLine: 1, endLine: 1, startColumn: 0, endColumn: 1, updatedAt: 0,
    })));
    let active: string | undefined;
    const starts: Array<string | undefined> = [];
    const pool = {
      size: 1,
      async runSynthPass(name: string) {
        if (name === 'ifaceEdges') starts.push(active);
        return { edges: name === 'fieldEdges' ? [{ source: 'a', target: 'b', kind: 'calls' as const }] : [], ms: 1 };
      },
    };

    const count = await synthesizeCallbackEdges(queries, ctx, (_done, _total, detail) => { active = detail; }, pool, () => {
      now += 31;
      return null;
    }, () => { now += 11; });

    const stage = logs.findIndex((line) => line.startsWith('[synth-timing] pass-stage:'));
    const scan = logs.indexOf('[synth-timing] collect-inputs: 80ms');
    expect(stage).toBeGreaterThanOrEqual(0);
    expect(scan).toBeGreaterThan(stage);
    expect(logs).toContain('[synth-timing] dedupe-merge: 0ms');
    expect(logs).toContain('[synth-timing] insertMergedEdges: 31ms');
    expect(count).toBe(1);
    expect(starts).toEqual(['Linking interface dispatch']);
    expect(graphCount).not.toHaveBeenCalled();
    expect(queries.getOutgoingEdges('a').map((edge) => edge.target)).toEqual(['b']);
  });
});
