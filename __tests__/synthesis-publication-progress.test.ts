import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseConnection } from '../src/db';
import { QueryBuilder } from '../src/db/queries';
import { SynthesisStage, type SynthesisPublishProgress } from '../src/db/synthesis-stage';
import type { SqliteDatabase } from '../src/db/sqlite-adapter';

function barrier() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

describe('synthesis publication progress', () => {
  let directory: string;
  let connection: DatabaseConnection;
  let raw: SqliteDatabase;
  let stage: SynthesisStage;

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-publication-progress-'));
    connection = DatabaseConnection.initialize(path.join(directory, 'index.db'));
    raw = connection.getDb();
    const queries = new QueryBuilder(raw);
    queries.insertNodes(['a', 'b'].map((id) => ({
      id, name: id, qualifiedName: id, kind: 'function', language: 'typescript',
      filePath: `${id}.ts`, startLine: 1, endLine: 1, startColumn: 0, endColumn: 1, updatedAt: 0,
    })));
    for (const file of ['a.ts', 'b.ts', 'c.ts']) queries.upsertFile({
      path: file, contentHash: 'hash', language: 'typescript', size: 1,
      modifiedAt: 1, indexedAt: 1, nodeCount: 0, errors: [], generated: false,
    });
    stage = new SynthesisStage(connection.getPath());
  });

  afterEach(() => {
    stage.close();
    connection.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  const populate = (table: 'main.edges' | 'temp.synthesis_edges', count: number, offset: number, metadata = '{"synthesizedBy":"progress-fixture"}') => {
    const database = table === 'main.edges' ? raw : stage.db;
    database.transaction(() => {
      const insert = database.prepare(`INSERT INTO ${table} (id, source, target, kind, metadata, line)
        VALUES (?, 'a', 'b', 'calls', ?, ?)`);
      for (let line = 1; line <= count; line++) insert.run(offset + line * 13, metadata, line);
    })();
  };

  it('counts examined rows across sparse IDs and waits for post-commit backpressure before completion', async () => {
    const count = 2_103;
    populate('main.edges', count, 2 ** 32);
    populate('temp.synthesis_edges', count, 2 ** 40);
    new QueryBuilder(raw).replaceSynthesisInputs(['a.ts', 'b.ts']);
    const input = stage.db.prepare('INSERT INTO temp.synthesis_inputs(file_path) VALUES (?)');
    for (const file of ['b.ts', 'c.ts', 'not-indexed.ts']) input.run(file);
    const before = barrier();
    const after = barrier();
    const reachedAfter = barrier();
    const observed: SynthesisPublishProgress[] = [];
    let backpressureCalls = 0;
    const publishing = stage.publish(() => {
      if (++backpressureCalls === 1) return before.promise;
      reachedAfter.release();
      return after.promise;
    }, (progress) => observed.push(progress));

    expect(observed).toEqual([{ stage: 'waiting', current: 0, total: 0 }]);
    before.release();
    try {
      await Promise.race([reachedAfter.promise, publishing]);
      expect(observed.at(-1)).toEqual({ stage: 'checkpointing', current: 0, total: 0 });
      expect(observed.some(({ stage }) => stage === 'complete')).toBe(false);
      // The committed generation is already visible; completion still waits
      // for its post-publication pressure hook instead of promising early.
      expect(raw.prepare('SELECT file_path FROM synthesis_inputs ORDER BY file_path').all())
        .toEqual([{ file_path: 'b.ts' }, { file_path: 'c.ts' }]);
    } finally {
      after.release();
      await publishing;
    }

    for (const name of ['preparing', 'comparing', 'inserting'] as const) {
      const measured = observed.filter(({ stage, total }) => stage === name && total > 0);
      expect(measured.map(({ current }) => current)).toEqual([0, 2_000, count]);
      expect(measured.every(({ total }) => total === count)).toBe(true);
    }
    expect(observed.filter(({ stage }) => stage === 'inputs')).toEqual([
      { stage: 'inputs', current: 0, total: 5 },
      { stage: 'inputs', current: 2, total: 5 },
      { stage: 'inputs', current: 5, total: 5 },
    ]);
    expect(observed.find(({ stage }) => stage === 'committing')).toEqual({ stage: 'committing', current: 0, total: 0 });
    expect(observed.at(-1)).toEqual({ stage: 'complete', current: count * 2 + 5, total: count * 2 + 5 });
    expect(backpressureCalls).toBe(2);
    // Both generations were identical: progress measures rows checked, not
    // changed rows or the enormous numerical ID range traversed.
    expect(raw.prepare('SELECT COUNT(*) AS count, MIN(id) AS first FROM edges').get())
      .toEqual({ count, first: 2 ** 32 + 13 });
  });

  it('does not invent a row for an empty publication', async () => {
    const observed: SynthesisPublishProgress[] = [];

    await stage.publish(undefined, (progress) => observed.push(progress));

    expect(observed.at(-1)).toEqual({ stage: 'complete', current: 0, total: 0 });
    expect(observed.every(({ current, total }) => current === 0 && total === 0)).toBe(true);
  });

  it('does not report commit or completion after a failed write rolls back', async () => {
    populate('main.edges', 1, 10);
    populate('temp.synthesis_edges', 1, 100, '{"synthesizedBy":"new"}');
    raw.exec(`CREATE TRIGGER reject_publication BEFORE INSERT ON edges
      BEGIN SELECT RAISE(ABORT, 'publication write failed'); END`);
    const observed: SynthesisPublishProgress[] = [];

    await expect(stage.publish(undefined, (progress) => observed.push(progress))).rejects.toThrow('publication write failed');

    expect(observed.some(({ stage }) => stage === 'committing' || stage === 'checkpointing' || stage === 'complete')).toBe(false);
    expect(raw.prepare('SELECT metadata FROM edges').get()).toEqual({ metadata: '{"synthesizedBy":"progress-fixture"}' });
  });

  it('leaves completion unreported when post-commit backpressure fails', async () => {
    populate('temp.synthesis_edges', 1, 100);
    let calls = 0;
    const observed: SynthesisPublishProgress[] = [];

    await expect(stage.publish(() => ++calls === 1 ? null : Promise.reject(new Error('checkpoint failed')),
      (progress) => observed.push(progress))).rejects.toThrow('checkpoint failed');

    expect(raw.prepare('SELECT COUNT(*) AS count FROM edges').get()).toEqual({ count: 1 });
    expect(observed.at(-1)).toEqual({ stage: 'checkpointing', current: 0, total: 0 });
    expect(observed.some(({ stage }) => stage === 'complete')).toBe(false);
  });
});
