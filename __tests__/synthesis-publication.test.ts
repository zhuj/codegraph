import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseConnection } from '../src/db';
import { QueryBuilder } from '../src/db/queries';
import { SynthesisStage, SYNTHESIZED_EDGE } from '../src/db/synthesis-stage';
import type { SqliteDatabase } from '../src/db/sqlite-adapter';
import type { Edge, EdgeKind } from '../src/types';

interface StoredEdge {
  source: string;
  target: string;
  kind: string;
  metadata: string | null;
  line: number | null;
  col: number | null;
  provenance: string | null;
}

const fields = 'source, target, kind, metadata, line, col, provenance';
const owned = (changes: Partial<StoredEdge> = {}): StoredEdge => ({
  source: 'a', target: 'b', kind: 'calls',
  metadata: '{"synthesizedBy":"test-pass"}', line: 1, col: null, provenance: null,
  ...changes,
});

function put(db: SqliteDatabase, edge: StoredEdge): void {
  db.prepare(`INSERT OR IGNORE INTO edges (${fields}) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(edge.source, edge.target, edge.kind, edge.metadata, edge.line, edge.col, edge.provenance);
}

describe.each(['temp', 'synthesis_stage'] as const)('synthesis publication (%s)', schema => {
  let dir: string;
  let connection: DatabaseConnection;
  let raw: SqliteDatabase;
  let stage: SynthesisStage | undefined;

  beforeEach(() => {
    vi.stubEnv('CODEGRAPH_SYNTHESIS_STAGE_DB', schema === 'synthesis_stage' ? '1' : undefined);
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-synthesis-publication-'));
    connection = DatabaseConnection.initialize(path.join(dir, 'index.db'));
    raw = connection.getDb();
    const queries = new QueryBuilder(raw);
    queries.insertNodes(['a', 'b', 'c'].map(id => ({
      id, name: id, qualifiedName: id, kind: 'function', language: 'typescript',
      filePath: `${id}.ts`, startLine: 1, endLine: 1, startColumn: 0, endColumn: 1, updatedAt: 0,
    })));
    for (const file of ['a.ts', 'b.ts', 'c.ts']) queries.upsertFile({
      path: file, contentHash: 'hash', language: 'typescript', size: 1,
      modifiedAt: 1, indexedAt: 1, nodeCount: 1, errors: [], generated: false,
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    stage?.close();
    stage = undefined;
    connection.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const openStage = (): SynthesisStage => stage = new SynthesisStage(connection.getPath());
  const rows = () => raw.prepare(`SELECT id, ${fields} FROM edges ORDER BY id`).all();
  const payloads = () => raw.prepare(`SELECT ${fields} FROM edges ORDER BY line, col, kind`).all();
  const inputs = () => raw.prepare('SELECT file_path FROM synthesis_inputs ORDER BY file_path').all();
  const stageInputs = (...files: string[]) => {
    const insert = stage!.db.prepare('INSERT INTO temp.synthesis_inputs(file_path) VALUES (?)');
    for (const file of files) insert.run(file);
  };

  it('matches trigger staging in payload and row order when bulk inserts bypass the view trigger', () => {
    put(raw, owned({ line: null, metadata: 'malformed base' }));
    put(raw, owned({ line: 9 }));
    const candidate = openStage();
    vi.stubEnv('CODEGRAPH_SYNTHESIS_STAGE_DB', undefined);
    const reference = new SynthesisStage(connection.getPath());
    try {
      const base = { source: 'a', target: 'b', kind: 'calls' } as const;
      const batch: Edge[] = [
        { ...base, line: -1, column: -1 },
        { ...base, source: 'missing', line: 2 },
        { ...base, target: 'missing', line: 3 },
        { ...base, line: 9, metadata: { synthesizedBy: 'new-pass' } },
        { ...base, kind: 'contains', metadata: { synthesizedBy: 'first' } },
        { ...base, kind: 'contains', line: -1, column: -1, provenance: 'heuristic' },
        ...Array.from({ length: 128 }, (_, i) => ({ ...base, line: 200 - i, column: 0 })),
        { ...base, kind: 'contains', metadata: { synthesizedBy: 'later-batch' } },
      ];
      const readStage = (db: SqliteDatabase, storage: typeof schema) => db.prepare(
        `SELECT id, ${fields} FROM ${storage}.synthesis_edges ORDER BY id`
      ).all();

      new QueryBuilder(reference.db).insertEdges(batch);
      candidate.db.exec('DROP TRIGGER temp.synthesis_insert');
      candidate.queries.insertEdges(batch);

      expect(readStage(candidate.db, schema)).toEqual(readStage(reference.db, 'temp'));
    } finally {
      reference.close();
    }
  });

  it('exposes staged prerequisites on the writer connection only and rolls them back with the transaction', () => {
    const candidate = openStage();
    const readPrerequisites = (db: SqliteDatabase) => db.prepare(
      `SELECT kind FROM edges WHERE source = 'a' ORDER BY kind`
    ).all();
    const rollback = new Error('test rollback');

    expect(() => candidate.db.transaction(() => {
      candidate.queries.insertEdges([{ source: 'a', target: 'b', kind: 'contains' }]);
      expect(readPrerequisites(candidate.db)).toEqual([{ kind: 'contains' }]);
      candidate.queries.insertEdges([{ source: 'a', target: 'c', kind: 'implements' }]);
      expect(readPrerequisites(candidate.db)).toEqual([{ kind: 'contains' }, { kind: 'implements' }]);
      expect(readPrerequisites(raw)).toEqual([]);
      throw rollback;
    })()).toThrow(rollback);

    expect(readPrerequisites(candidate.db)).toEqual([]);
  });

  it('leaves identical edge payloads, row IDs and inputs unwritten', async () => {
    const base = owned({ line: 0, metadata: 'malformed ordinary metadata', provenance: 'heuristic' });
    const structural = owned({ kind: 'contains', line: null });
    const dispatch = owned({ line: 4, col: 2, provenance: 'heuristic' });
    for (const edge of [base, structural, dispatch]) put(raw, edge);
    new QueryBuilder(raw).replaceSynthesisInputs(['a.ts', 'b.ts']);
    openStage();
    put(stage!.db, structural);
    put(stage!.db, dispatch);
    stageInputs('b.ts', 'a.ts');
    const before = rows();
    const beforeInputs = inputs();

    // A no-op should not even attempt a rewrite: BEFORE INSERT runs before a
    // uniqueness conflict can make INSERT OR IGNORE harmless to the final rows.
    for (const table of ['edges', 'synthesis_inputs']) for (const action of ['INSERT', 'UPDATE', 'DELETE']) {
      raw.exec(`CREATE TRIGGER reject_${table}_${action} BEFORE ${action} ON ${table}
        BEGIN SELECT RAISE(ABORT, 'unchanged publication rewritten'); END`);
    }

    await stage!.publish();

    expect(rows()).toEqual(before);
    expect(inputs()).toEqual(beforeInputs);
  });

  it.each([
    ['metadata', owned({ metadata: '{"synthesizedBy":"test-pass","via":"old"}' }),
      owned({ metadata: '{"synthesizedBy":"test-pass","via":"new"}' })],
    ['metadata serialization', owned({ metadata: '{"synthesizedBy":"test-pass","via":"same"}' }),
      owned({ metadata: '{ "via": "same", "synthesizedBy": "test-pass" }' })],
    ['provenance', owned(), owned({ provenance: 'heuristic' })],
    ['NULL line to -1', owned({ line: null }), owned({ line: -1 })],
    ['-1 line to NULL', owned({ line: -1 }), owned({ line: null })],
    ['NULL column to -1', owned({ col: null }), owned({ col: -1 })],
    ['-1 column to NULL', owned({ col: -1 }), owned({ col: null })],
  ] as Array<[string, StoredEdge, StoredEdge]>)('publishes changed %s under the same normalized identity', async (_name, before, after) => {
    put(raw, before);
    openStage();
    put(stage!.db, after);

    await stage!.publish();

    expect(payloads()).toEqual([after]);
  });

  it('keeps ordinary collisions, including a base edge inserted after staging, and the first staged duplicate', async () => {
    const oldBase = owned({ line: null, col: null, metadata: '{"synthesizedBy":null,"base":true}' });
    put(raw, oldBase);
    openStage();
    // NULL and -1 are the same uniqueness key, even though their stored values
    // must remain distinct when a synthesized payload is replaced.
    put(stage!.db, owned({ line: -1, col: -1 }));
    put(stage!.db, owned({ line: 2 }));
    const first = owned({ line: 3, metadata: '{"synthesizedBy":"first-pass"}' });
    put(stage!.db, first);
    put(stage!.db, owned({ line: 3, metadata: '{"synthesizedBy":"second-pass"}' }));
    const lateBase = owned({ line: 2, metadata: 'late malformed base', provenance: 'static' });
    put(raw, lateBase);
    const bases = rows();

    await stage!.publish();

    expect(payloads()).toEqual([oldBase, lateBase, first]);
    expect(rows().filter(row => row.line !== 3)).toEqual(bases);
  });

  it('replaces removed and new rows and inputs while retaining an unchanged row', async () => {
    const retained = owned({ line: 1 });
    const removed = owned({ line: 2 });
    const added = owned({ line: 3, target: 'c' });
    put(raw, retained);
    put(raw, removed);
    const retainedBefore = rows()[0];
    new QueryBuilder(raw).replaceSynthesisInputs(['a.ts', 'b.ts']);
    openStage();
    put(stage!.db, retained);
    put(stage!.db, added);
    stageInputs('b.ts', 'c.ts', 'not-indexed.ts');

    await stage!.publish();

    expect(payloads()).toEqual([retained, added]);
    expect(rows().find(row => row.line === 1)).toEqual(retainedBefore);
    expect(inputs()).toEqual([{ file_path: 'b.ts' }, { file_path: 'c.ts' }]);
  });

  it.each([
    ['outgoing', false], ['incoming', false], ['between', false],
    ['outgoing', true], ['incoming', true], ['between', true],
  ] as const)(
    'keeps %s read sets and explicit ordering identical after no-op, differential and full replacement (object rows=%s)',
    async (direction, objectRows) => {
      if (objectRows) {
        const prepare = raw.prepare.bind(raw);
        // The database and statements stay real; emulate only the older
        // runtime's absence of the array-row capability.
        vi.spyOn(raw, 'prepare').mockImplementation(sql => ({
          ...prepare(sql), rowsAsArrays: () => undefined,
        }));
      }
      const queries = new QueryBuilder(raw);
      const retained = owned({ line: 1 });
      const changed = owned({ target: 'c', line: 30 });
      const removed = owned({ source: 'b', target: 'c', kind: 'implements', line: 9 });
      const structural = owned({ source: 'c', target: 'a', kind: 'contains', line: null });
      const original = [changed, retained, removed, structural];
      for (const edge of original) put(raw, edge);
      // These base rows have newer IDs than their synthesized counterparts.
      // Full replacement used to put all synthesized rows after them again.
      for (const edge of [
        owned({ line: 7, col: 2, metadata: '{"refName":"b"}', provenance: 'static' }),
        owned({ line: 7, col: 1, metadata: null, provenance: 'heuristic' }),
        owned({ source: 'b', target: 'c', kind: 'implements', line: 11, metadata: 'malformed base' }),
        owned({ source: 'c', target: 'a', kind: 'contains', line: 3, metadata: '{}' }),
      ]) put(raw, edge);
      const ids = ['c', 'a', 'b', 'a'];
      const read = () => {
        const select = (kinds?: EdgeKind[], ordered = false) => direction === 'outgoing'
          ? queries.getOutgoingEdgesFrom(ids, kinds, { ordered })
          : direction === 'incoming'
            ? queries.getIncomingEdgesTo(ids, kinds, { ordered })
            : queries.findEdgesBetweenNodes(ids, kinds);
        // Default batches promise a set of edges, while first/capped readers
        // explicitly opt into stable ordering independent of retained row IDs.
        return {
          all: select(undefined, true), filtered: select(['contains', 'calls'], true),
          defaultAll: select().map(edge => JSON.stringify(edge)).sort(),
          defaultFiltered: select(['contains', 'calls']).map(edge => JSON.stringify(edge)).sort(),
        };
      };
      const fullReplacement = (edges: StoredEdge[]) => raw.transaction(() => {
        raw.exec(`DELETE FROM edges WHERE ${SYNTHESIZED_EDGE}`);
        for (const edge of edges) put(raw, edge);
      })();

      openStage();
      for (const edge of [...original].reverse()) put(stage!.db, edge);
      await stage!.publish();
      const noOp = read();
      fullReplacement([...original].reverse());
      expect(read()).toEqual(noOp);
      expect(noOp.all).toHaveLength(8);
      expect(noOp.all.filter(edge => edge.source === 'a' && edge.target === 'b' && edge.kind === 'calls')
        .map(edge => [edge.line, edge.column]))
        .toEqual([[7, 1], [7, 2], [1, undefined]]);

      stage!.close();
      openStage();
      const replacement = [
        owned({ source: 'c', target: 'b', line: 20 }),
        structural,
        { ...changed, metadata: '{"synthesizedBy":"test-pass","via":"changed"}' },
        retained,
      ];
      for (const edge of replacement) put(stage!.db, edge);
      await stage!.publish();
      const differential = read();
      fullReplacement(replacement);

      expect(read()).toEqual(differential);
      expect(differential.all).toHaveLength(8);
      expect(differential.all.find(edge => edge.source === 'a' && edge.target === 'c')?.metadata)
        .toEqual({ synthesizedBy: 'test-pass', via: 'changed' });
      expect(differential.all.some(edge => edge.source === 'b' && edge.target === 'c' && edge.line === 9))
        .toBe(false);
    },
  );

  it.each([false, true])('preserves every JSON value and malformed-metadata fallback in batch reads (object rows=%s)', objectRows => {
    const cases: Array<[string | null, unknown]> = [
      [null, undefined], ['', undefined], [' \r\n\t', undefined],
      [' \n\t\r {"synthesizedBy":"test-pass","via":"payload"} \n', { synthesizedBy: 'test-pass', via: 'payload' }],
      ['[1,"malformed-looking",{"synthesizedBy":"nested"}]', [1, 'malformed-looking', { synthesizedBy: 'nested' }]],
      ['"malformed base metadata"', 'malformed base metadata'],
      ['true', true], ['false', false], ['null', null], ['0', 0], ['-17.5e+2', -1750],
      [' \t [false,null] \r', [false, null]],
      ['malformed base metadata', undefined], ['broken json', undefined],
      ['\uFEFF{}', undefined], ['\u00a0{}', undefined], ['+1', undefined],
      ['undefined', undefined], ['Infinity', undefined], ['NaN', undefined], ['//comment\n{}', undefined],
      ['{"synthesizedBy":', undefined], ['not valid json', undefined], ['tru', undefined],
      ['[)', undefined], ['"unterminated', undefined], ['-', undefined], ['01', undefined], ['1e', undefined],
    ];
    for (const [line, [metadata]] of cases.entries()) put(raw, owned({ line, metadata }));
    if (objectRows) {
      const prepare = raw.prepare.bind(raw);
      vi.spyOn(raw, 'prepare').mockImplementation(sql => ({ ...prepare(sql), rowsAsArrays: () => undefined }));
    }
    const queries = new QueryBuilder(raw);
    const reads = [
      queries.getOutgoingEdgesFrom(['a']), queries.getIncomingEdgesTo(['b']),
      queries.getOutgoingEdgesFrom(['a'], undefined, { ordered: true }),
      queries.getIncomingEdgesTo(['b'], undefined, { ordered: true }),
      queries.findEdgesBetweenNodes(['a', 'b']),
    ];
    for (const edges of reads) {
      expect(edges).toHaveLength(cases.length);
      const byLine = new Map(edges.map(edge => [edge.line, edge.metadata]));
      for (const [line, [, expected]] of cases.entries()) expect(byLine.get(line)).toEqual(expected);
      for (const edge of edges) expect(Object.getPrototypeOf(edge)).toBe(Object.prototype);
    }
  });

  it.each([false, true])('keeps the existing parser behavior for SQLite BLOB metadata (object rows=%s)', objectRows => {
    const insert = raw.prepare('INSERT INTO edges(source, target, kind, metadata, line) VALUES (?, ?, ?, ?, ?)');
    const blobs = [Buffer.from('{"synthesizedBy":"blob","value":3}'), Buffer.from([48]), Buffer.from([255, 0])];
    for (const [line, blob] of blobs.entries()) insert.run('a', 'b', 'calls', blob, line);
    expect(raw.prepare('SELECT DISTINCT typeof(metadata) AS storage FROM edges').all())
      .toEqual([{ storage: 'blob' }]);
    if (objectRows) {
      const prepare = raw.prepare.bind(raw);
      vi.spyOn(raw, 'prepare').mockImplementation(sql => ({ ...prepare(sql), rowsAsArrays: () => undefined }));
    }
    const queries = new QueryBuilder(raw);
    // The unchanged single-node reader is the compatibility reference. Node
    // and Bun may expose different binary objects and JSON coercion behavior.
    const expected = queries.getOutgoingEdges('a');
    const reads = [
      queries.getOutgoingEdgesFrom(['a']), queries.getIncomingEdgesTo(['b']),
      queries.getOutgoingEdgesFrom(['a'], undefined, { ordered: true }),
      queries.getIncomingEdgesTo(['b'], undefined, { ordered: true }),
      queries.findEdgesBetweenNodes(['a', 'b']),
    ];
    for (const edges of reads) {
      expect(edges).toHaveLength(blobs.length);
      for (const edge of expected) expect(edges.find(candidate => candidate.line === edge.line)).toEqual(edge);
    }
  });

  it.each([false, true])('keeps SQLite binary Unicode and NULL coordinate order (object rows=%s)', objectRows => {
    const queries = new QueryBuilder(raw);
    const bmp = 'function:\ue000';
    const supplementary = 'function:\u{10000}';
    queries.insertNodes([bmp, supplementary].map((id, index) => ({
      id, name: `unicode${index}`, qualifiedName: `unicode${index}`, kind: 'function', language: 'typescript',
      filePath: 'a.ts', startLine: 1, endLine: 1, startColumn: 0, endColumn: 1, updatedAt: 0,
    })));
    for (const id of [supplementary, bmp]) {
      put(raw, owned({ target: id }));
      put(raw, owned({ source: id }));
    }
    for (const [line, col] of [[-1, 1], [null, 2], [1, -2], [1, null]] as const) {
      put(raw, owned({ line, col }));
    }
    if (objectRows) {
      const prepare = raw.prepare.bind(raw);
      vi.spyOn(raw, 'prepare').mockImplementation(sql => ({ ...prepare(sql), rowsAsArrays: () => undefined }));
    }
    const ids = [supplementary, 'b', bmp, 'a'];
    const outgoing = queries.getOutgoingEdgesFrom(ids, undefined, { ordered: true });
    const incoming = queries.getIncomingEdgesTo(ids, undefined, { ordered: true });
    const between = queries.findEdgesBetweenNodes(ids);

    expect(outgoing.filter(edge => edge.source === 'a' && edge.target !== 'b').map(edge => edge.target))
      .toEqual([bmp, supplementary]);
    expect(incoming.filter(edge => edge.target === 'b' && edge.source !== 'a').map(edge => edge.source))
      .toEqual([bmp, supplementary]);
    expect(between).toEqual(outgoing);
    for (const edges of [outgoing, incoming, between]) {
      expect(edges.filter(edge => edge.source === 'a' && edge.target === 'b')
        .map(edge => [edge.line, edge.column]))
        .toEqual([[undefined, 2], [-1, 1], [1, undefined], [1, -2]]);
    }
  });

  it('publishes an empty stage using ownership, not provenance or JSON truthiness', async () => {
    const ordinaryMetadata = [null, 'broken json', 'null', '[]', '{}', '{"synthesizedBy":null}'];
    for (const [line, metadata] of ordinaryMetadata.entries()) put(raw, owned({ line, metadata, provenance: 'heuristic' }));
    const ordinary = rows();
    for (const [index, value] of ['', false, 0, 'go-method-contains'].entries()) {
      put(raw, owned({ line: 100 + index, kind: 'contains', metadata: JSON.stringify({ synthesizedBy: value }) }));
    }
    new QueryBuilder(raw).replaceSynthesisInputs(['a.ts']);
    openStage();

    await stage!.publish();

    expect(rows()).toEqual(ordinary);
    expect(inputs()).toEqual([]);
  });

  it.each(['ABORT', 'ROLLBACK'])('preserves the original %s failure and rolls back changed edges and inputs', async conflict => {
    put(raw, owned({ line: 1, metadata: '{"synthesizedBy":"old"}' }));
    put(raw, owned({ line: 2, metadata: 'ordinary' }));
    new QueryBuilder(raw).replaceSynthesisInputs(['a.ts']);
    const before = rows();
    const beforeInputs = inputs();
    openStage();
    put(stage!.db, owned({ line: 1, metadata: '{"synthesizedBy":"new"}' }));
    put(stage!.db, owned({ line: 3 }));
    stageInputs('b.ts');
    raw.exec(`CREATE TRIGGER fail_input BEFORE INSERT ON synthesis_inputs
      WHEN NEW.file_path = 'b.ts' BEGIN SELECT RAISE(${conflict}, 'input publication failed'); END`);

    await expect(stage!.publish()).rejects.toThrow('input publication failed');

    expect(rows()).toEqual(before);
    expect(inputs()).toEqual(beforeInputs);
  });

  it('keeps the previous complete result visible to another connection between publication batches', async () => {
    const count = 4505;
    raw.transaction(() => {
      const insert = raw.prepare(`INSERT INTO edges (${fields}) VALUES ('a', 'b', 'calls', ?, ?, NULL, NULL)`);
      for (let line = 1; line <= count; line++) insert.run('{"synthesizedBy":"old"}', line);
    })();
    new QueryBuilder(raw).replaceSynthesisInputs(['a.ts']);
    openStage();
    stage!.db.transaction(() => {
      const insert = stage!.db.prepare(`INSERT INTO edges (${fields}) VALUES ('a', 'b', 'calls', ?, ?, NULL, NULL)`);
      for (let line = 1; line <= count; line++) insert.run('{"synthesizedBy":"new"}', line);
    })();
    stageInputs('b.ts');
    const snapshot = () => ({
      edges: raw.prepare('SELECT metadata, COUNT(*) AS count, SUM(line) AS lines FROM edges GROUP BY metadata ORDER BY metadata').all(),
      inputs: inputs(),
    });
    const before = snapshot();
    let clock = 0;
    // Make cooperative yields deterministic without mocking SQLite or relying
    // on a sufficiently slow host to cross the real elapsed-time threshold.
    vi.spyOn(Date, 'now').mockImplementation(() => clock += 300);
    const observed: ReturnType<typeof snapshot>[] = [];
    let watching = true;
    let pending: ReturnType<typeof setImmediate>;
    const observe = () => {
      observed.push(snapshot());
      if (watching) pending = setImmediate(observe);
    };
    const publishing = stage!.publish();
    pending = setImmediate(observe);
    try {
      await publishing;
    } finally {
      watching = false;
      clearImmediate(pending);
    }
    const after = snapshot();

    expect(observed.length).toBeGreaterThan(0);
    for (const seen of observed) expect([before, after]).toContainEqual(seen);
    expect(after).toEqual({
      edges: [{ metadata: '{"synthesizedBy":"new"}', count, lines: count * (count + 1) / 2 }],
      inputs: [{ file_path: 'b.ts' }],
    });
  });

  it('publishes several pages of sparse large row IDs without skipping or repeating rows', async () => {
    const count = 4505;
    const firstId = 2 ** 32;
    raw.transaction(() => {
      const insert = raw.prepare(`INSERT INTO edges (id, ${fields}) VALUES (?, 'a', 'b', 'calls', ?, ?, NULL, NULL)`);
      for (let index = 0; index < count; index++) {
        insert.run(firstId + index * 11, '{"synthesizedBy":"old"}', index + 1);
      }
    })();
    const base = owned({ line: count + 1, metadata: 'ordinary' });
    put(raw, base);
    const baseBefore = rows().find(row => row.line === count + 1);
    openStage();
    stage!.db.transaction(() => {
      const insert = stage!.db.prepare(`INSERT INTO ${schema}.synthesis_edges (id, ${fields}) VALUES (?, 'a', 'b', 'calls', ?, ?, NULL, NULL)`);
      for (let index = 0; index < count; index++) {
        insert.run(firstId + index * 13, '{"synthesizedBy":"new"}', index + 1);
      }
    })();

    await stage!.publish();

    const actual = payloads();
    expect(actual).toHaveLength(count + 1);
    expect(actual.slice(0, count)).toEqual(Array.from({ length: count }, (_, index) =>
      owned({ line: index + 1, metadata: '{"synthesizedBy":"new"}' })));
    expect(rows().find(row => row.line === count + 1)).toEqual(baseBefore);
  });
});
