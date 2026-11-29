import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseConnection } from '../src/db';
import { QueryBuilder } from '../src/db/queries';
import { createResolver } from '../src/resolution';
import { synthesizeCallbackEdges } from '../src/resolution/callback-synthesizer';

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

    await resolver.refreshSynthesis(db.getPath(), (done) => { if (done === 0) now += 7; }, () => {
      now += 13;
      return Promise.resolve();
    });

    expect(logs.filter((line) => line.startsWith('[phase-timing] callback-synthesis'))).toEqual([
      '[phase-timing] callback-synthesis-publish: 26ms',
      '[phase-timing] callback-synthesis: 33ms',
    ]);
  });

  it('measures pooled passes and input collection independently of merge and insertion', async () => {
    const ctx = createResolver(dir, queries).getResolutionContext();
    const files = Array.from({ length: 80 }, (_, i) => `file${i}.ts`);
    vi.spyOn(ctx, 'getAllFiles').mockReturnValue(files);
    vi.spyOn(ctx, 'readFile').mockImplementation(() => { now += 1; return null; });
    queries.insertNodes(['a', 'b'].map(id => ({
      id, name: id, qualifiedName: id, kind: 'function', language: 'typescript', filePath: `${id}.ts`,
      startLine: 1, endLine: 1, startColumn: 0, endColumn: 1, updatedAt: 0,
    })));
    const pool = {
      size: 1,
      async runSynthPass(name: string) {
        return { edges: name === 'fieldEdges' ? [{ source: 'a', target: 'b', kind: 'calls' as const }] : [], ms: 1 };
      },
    };

    const count = await synthesizeCallbackEdges(queries, ctx, undefined, pool, () => {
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
    expect(queries.getOutgoingEdges('a').map((edge) => edge.target)).toEqual(['b']);
  });
});
