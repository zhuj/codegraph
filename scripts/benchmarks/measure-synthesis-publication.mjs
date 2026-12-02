#!/usr/bin/env node
/**
 * Compare the former atomic synthesis replacement (654a4a0f) with the ACTUAL
 * built SynthesisStage, with and without its progress observer. Never opens an
 * existing project/database: all fixtures live in a fresh mkdtemp directory.
 *
 * Build separately, then:
 *   node scripts/benchmarks/measure-synthesis-publication.mjs --help
 *   node scripts/benchmarks/measure-synthesis-publication.mjs --output /tmp/publish.json
 *   node scripts/benchmarks/measure-synthesis-publication.mjs --nodes 50000 \
 *     --base-edges 150000 --synth-edges 50000 --files 5000 --iterations 3 \
 *     --output /tmp/publish-50k.json
 *
 * Timings exclude fixture creation, stage population and validation. Read probes
 * use a separate normally configured read-only connection after commit. They
 * measure this synthetic graph, not cold-disk or production-query performance.
 * Progress mode measures callback/snapshot overhead, not terminal rendering.
 * No checkpoint/backpressure reader contention is simulated. WAL bytes are
 * recorded before publisher close/checkpoint. Main-row changes are separate
 * from private TEMP writes. Logical hashes include every stored edge payload
 * column and the input set; volatile database row IDs are deliberately excluded.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const OWNED = "CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.synthesizedBy') END IS NOT NULL";
const MODES = ['baseline', 'candidate', 'candidate-progress'];
const help = `Usage: node scripts/benchmarks/measure-synthesis-publication.mjs [options]

  --dist PATH           Built engine directory (default: repository dist)
  --baseline-dist PATH  Actual historical QueryBuilder for read timing
  --nodes N             Nodes in each fixture (default: 20000; maximum: 100000)
  --base-edges N        Unchanged base edges (default: 60000; maximum: 500000)
  --synth-edges N       Old synthesized edges (default: 20000; maximum: 100000)
  --files N             Indexed files (default: 2000; maximum: 20000)
  --hub-edges N         Base edges concentrated on two hubs (default: 4000)
  --malformed-every N   Malformed base metadata every N rows (default: 11; 0: none)
  --iterations N        Repetitions per case/mode (default: 2; maximum: 10)
  --changes LIST        Percent changed: default 0,1,100; at most six cases
  --modes LIST          baseline,candidate,candidate-progress (default: all)
  --probe-count N       Single-node read probes (default: 64; maximum: 256)
  --batch-size N        IDs in each batch-read probe (default: 500; maximum: 1000)
  --temp-root PATH      Parent for a NEW temporary fixture directory
  --output FILE.json    Write complete diagnostics and results as JSON
  --keep                Retain only this run's generated fixture directory
  --help                Show this help; never builds or modifies a real index

Changed edges rotate among payload updates, removals, and changed target
identities. Input paths move to a different indexed-file set; invalid directory
paths remain excluded. Fixture sizes are capped to prevent accidental huge runs.
Modes alternate order across repetitions; all copies start from the same base.
Hash/canonical-read/set-read mismatch fails the run. Unordered batch order is
reported separately because it is not a stable query contract.
Use --malformed-every 0 for an all-valid metadata read control; the default
deliberately exercises corrupt-row handling, not a production distribution.
`;

function parseArgs() {
  const out = { dist: path.join(ROOT, 'dist'), nodes: 20000, baseEdges: 60000,
    synthEdges: 20000, files: 2000, hubEdges: 4000, malformedEvery: 11, iterations: 2, changes: [0, 1, 100],
    modes: [...MODES], probeCount: 64, batchSize: 500, tempRoot: os.tmpdir(), output: null, keep: false, baselineDist: null };
  const numbers = new Map([['--nodes', ['nodes', 2, 100000]], ['--base-edges', ['baseEdges', 0, 500000]],
    ['--synth-edges', ['synthEdges', 1, 100000]], ['--files', ['files', 2, 20000]],
    ['--iterations', ['iterations', 1, 10]], ['--probe-count', ['probeCount', 1, 256]],
    ['--hub-edges', ['hubEdges', 0, 100000]], ['--batch-size', ['batchSize', 1, 1000]],
    ['--malformed-every', ['malformedEvery', 0, 500000]]]);
  for (let i = 2; i < process.argv.length; i++) {
    const arg = process.argv[i];
    if (arg === '--help') { process.stdout.write(help); return null; }
    if (arg === '--keep') { out.keep = true; continue; }
    const value = process.argv[++i];
    if (value === undefined || value.startsWith('--')) throw new Error(`Missing value for ${arg}`);
    if (numbers.has(arg)) {
      const [key, min, max] = numbers.get(arg);
      const n = Number(value);
      if (!Number.isSafeInteger(n) || n < min || n > max) throw new Error(`${arg} must be ${min}..${max}`);
      out[key] = n;
    } else if (arg === '--changes') {
      out.changes = [...new Set(value.split(',').map(Number))];
      if (!out.changes.length || out.changes.length > 6 || out.changes.some(n => !Number.isFinite(n) || n < 0 || n > 100)) {
        throw new Error('--changes needs at most six percentages in 0..100');
      }
    } else if (arg === '--modes') {
      out.modes = [...new Set(value.split(','))];
      if (!out.modes.length || out.modes.some(mode => !MODES.includes(mode))) throw new Error('Unknown --modes entry');
    } else if (arg === '--dist') out.dist = path.resolve(value);
    else if (arg === '--baseline-dist') out.baselineDist = path.resolve(value);
    else if (arg === '--temp-root') out.tempRoot = path.resolve(value);
    else if (arg === '--output') {
      if (!value.endsWith('.json')) throw new Error('--output must have a .json suffix');
      out.output = path.resolve(value);
    } else throw new Error(`Unknown argument: ${arg}`);
  }
  if (out.files > out.nodes) throw new Error('--files cannot exceed --nodes');
  return out;
}

function hashRows(rows) {
  const hash = createHash('sha256');
  let count = 0;
  for (const row of rows) { hash.update(JSON.stringify(row)); hash.update('\n'); count++; }
  return { count, sha256: hash.digest('hex') };
}

function mix(value) {
  value = Math.imul(value ^ (value >>> 16), 0x45d9f3b);
  value = Math.imul(value ^ (value >>> 16), 0x45d9f3b);
  return (value ^ (value >>> 16)) >>> 0;
}
const nodeId = n => `method:${n.toString(16).padStart(32, '0')}`;
const filePath = n => `src/f${String(n).padStart(6, '0')}.ts`;

function edgeAt(i, options, synthesized) {
  const row = [nodeId(mix(i) % options.nodes), nodeId(mix(i ^ 0x51ed270b) % options.nodes),
    synthesized && i % 8 === 0 ? 'contains' : 'calls',
    synthesized ? JSON.stringify({ synthesizedBy: 'benchmark', registeredAt: `${filePath(i % options.files)}:${i}` })
      : (options.malformedEvery ?? 11) > 0 && i % (options.malformedEvery ?? 11) === 0
        ? 'malformed base metadata' : JSON.stringify({ refName: `method${i}`, resolvedBy: 'exact-match' }),
    i, i % 4 === 0 ? null : i % 4,
    synthesized && i % 8 !== 0 ? 'heuristic' : null];
  if (!synthesized && i < options.hubEdges) row[i % 2] = nodeId(i % 2);
  return row;
}

function buildTemplate(filename, schema, options) {
  const db = new DatabaseSync(filename);
  try {
    db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA cache_size=-64000; PRAGMA foreign_keys=ON;');
    db.exec(schema);
    const file = db.prepare('INSERT INTO files(path,content_hash,language,size,modified_at,indexed_at,node_count) VALUES (?,\'fixture\',\'typescript\',1024,0,0,?)');
    const node = db.prepare(`INSERT INTO nodes(id,kind,name,qualified_name,file_path,language,start_line,end_line,start_column,end_column,updated_at)
      VALUES (?,'method',?,?,?,'typescript',1,1,0,1,0)`);
    const edge = db.prepare('INSERT INTO edges(source,target,kind,metadata,line,col,provenance) VALUES (?,?,?,?,?,?,?)');
    const input = db.prepare('INSERT INTO synthesis_inputs(file_path) VALUES (?)');
    db.exec('BEGIN');
    for (let i = 0; i < options.files; i++) file.run(filePath(i), Math.ceil(options.nodes / options.files));
    for (let i = 0; i < options.nodes; i++) node.run(nodeId(i), `method${i}`, `Fixture.method${i}`, filePath(i % options.files));
    for (let i = 0; i < options.baseEdges; i++) edge.run(...edgeAt(i, options, false));
    for (let i = 0; i < options.synthEdges; i++) edge.run(...edgeAt(options.baseEdges + i, options, true));
    for (let i = 0; i < Math.floor(options.files / 2); i++) input.run(filePath(i));
    db.exec('COMMIT; PRAGMA wal_checkpoint(TRUNCATE)');
    return { sqlite: db.prepare('SELECT sqlite_version() AS version').get().version,
      bytes: fs.statSync(filename).size, baseHash: edgeDigest(db, false),
      compileOptions: db.prepare('PRAGMA compile_options').all().map(row => row.compile_options).filter(x => /TEMP_STORE|DEFAULT_CACHE_SIZE/.test(x)) };
  } finally { db.close(); }
}

// This deliberately retains the former raw-connection defaults and publish SQL.
// Do not "optimize" the baseline when changing the candidate implementation.
function baselineStage(filename, createDatabase) {
  const db = createDatabase(filename).db;
  db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA synchronous=NORMAL; PRAGMA wal_autocheckpoint=0;');
  db.exec(`CREATE TEMP TABLE synthesis_inputs(file_path TEXT PRIMARY KEY);
    CREATE TEMP TABLE synthesis_edges(id INTEGER PRIMARY KEY,source TEXT,target TEXT,kind TEXT,metadata TEXT,line INTEGER,col INTEGER,provenance TEXT);
    CREATE UNIQUE INDEX temp.synthesis_identity ON synthesis_edges(source,target,kind,IFNULL(line,-1),IFNULL(col,-1));
    CREATE INDEX temp.synthesis_source ON synthesis_edges(source,kind);
    CREATE INDEX temp.synthesis_target ON synthesis_edges(target,kind);
    CREATE TEMP VIEW edges AS SELECT * FROM main.edges WHERE NOT COALESCE((${OWNED}),0) UNION ALL SELECT * FROM synthesis_edges;
    CREATE TEMP TRIGGER synthesis_insert INSTEAD OF INSERT ON edges BEGIN
      INSERT OR IGNORE INTO synthesis_edges(source,target,kind,metadata,line,col,provenance)
      SELECT NEW.source,NEW.target,NEW.kind,NEW.metadata,NEW.line,NEW.col,NEW.provenance
      WHERE NOT EXISTS(SELECT 1 FROM main.edges WHERE source=NEW.source AND target=NEW.target AND kind=NEW.kind
        AND IFNULL(line,-1)=IFNULL(NEW.line,-1) AND IFNULL(col,-1)=IFNULL(NEW.col,-1) AND NOT COALESCE((${OWNED}),0)); END;`);
  return { db, close: () => db.close(), async publish() {
    let lastYield = performance.now();
    const maybeYield = async () => {
      if (performance.now() - lastYield < 250) return;
      await new Promise(resolve => setImmediate(resolve)); lastYield = performance.now();
    };
    db.exec('BEGIN IMMEDIATE');
    try {
      const remove = db.prepare(`DELETE FROM main.edges WHERE id IN (SELECT id FROM main.edges WHERE ${OWNED} LIMIT 2000)`);
      while (remove.run().changes > 0) await maybeYield();
      const insert = db.prepare(`INSERT OR IGNORE INTO main.edges(source,target,kind,metadata,line,col,provenance)
        SELECT source,target,kind,metadata,line,col,provenance FROM synthesis_edges WHERE id > ? AND id <= ?`);
      const max = db.prepare('SELECT MAX(id) AS id FROM synthesis_edges').get()?.id ?? 0;
      for (let i = 0; i < max; i += 2000) { insert.run(i, i + 2000); await maybeYield(); }
      db.exec(`DELETE FROM main.synthesis_inputs; INSERT INTO main.synthesis_inputs(file_path)
        SELECT file_path FROM temp.synthesis_inputs WHERE file_path IN (SELECT path FROM main.files)`);
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  } };
}

function populateStage(stage, options, percent) {
  const db = stage.db;
  const insert = db.prepare('INSERT INTO edges(source,target,kind,metadata,line,col,provenance) VALUES (?,?,?,?,?,?,?)');
  const changed = Math.floor(options.synthEdges * percent / 100);
  db.exec('BEGIN');
  for (let j = 0; j < options.synthEdges; j++) {
    const row = edgeAt(options.baseEdges + j, options, true);
    if (j < changed) {
      if (j % 3 === 1) continue;
      if (j % 3 === 2) row[1] = nodeId((mix((options.baseEdges + j) ^ 0x51ed270b) % options.nodes + 1) % options.nodes);
      row[3] = JSON.stringify({ ...JSON.parse(row[3]), revision: 2 });
      if (j % 3 === 0) row[6] = row[6] === null ? 'heuristic' : null;
    }
    insert.run(...row);
  }
  // Existing base ownership wins, including malformed metadata.
  if (options.baseEdges) {
    const row = edgeAt(0, options, false); row[3] = '{"synthesizedBy":"base-conflict"}'; insert.run(...row);
  }
  const putInput = db.prepare('INSERT INTO temp.synthesis_inputs(file_path) VALUES (?)');
  const oldInputs = Math.floor(options.files / 2), changedInputs = Math.floor(oldInputs * percent / 100);
  for (let i = 0; i < oldInputs; i++) putInput.run(filePath(i < changedInputs ? i + oldInputs : i));
  putInput.run('not-an-indexed-directory');
  db.exec('COMMIT');
  return { changedOldEdges: changed, stagedEdges: db.prepare('SELECT COUNT(*) AS n FROM temp.synthesis_edges').get().n,
    changedInputPaths: changedInputs, stagedInputPaths: oldInputs + 1 };
}

function sqlKind(sql) {
  const s = sql.replace(/\s+/g, ' ').trim().toLowerCase();
  if (/^delete from main\.edges\b/.test(s)) return 'edgesDeleted';
  if (/^insert(?: or \w+)? into main\.edges\b/.test(s)) return 'edgesInserted';
  if (/^update main\.edges\b/.test(s)) return 'edgesUpdated';
  if (/^(?:delete from|insert(?: or \w+)? into) main\.synthesis_inputs\b/.test(s)) return 'inputRowsChanged';
  if (/^(?:delete from|insert(?: or \w+)? into) temp\./.test(s)) return 'tempRowsChanged';
  if (/^(begin|commit|rollback)\b/.test(s)) return s.split(' ')[0];
  return 'otherSql';
}

function instrument(db) {
  const prepare = db.prepare.bind(db), exec = db.exec.bind(db);
  const total = prepare('SELECT total_changes() AS n');
  const counters = {};
  const add = (kind, ms, changes = 0) => {
    const item = counters[kind] ??= { calls: 0, milliseconds: 0, rowsChanged: 0 };
    item.calls++; item.milliseconds += ms; item.rowsChanged += Number(changes);
  };
  db.prepare = sql => {
    const statement = prepare(sql), kind = sqlKind(sql);
    const run = statement.run.bind(statement);
    statement.run = (...args) => { const t = performance.now(); const result = run(...args); add(kind, performance.now() - t, result.changes); return result; };
    return statement;
  };
  db.exec = sql => {
    const kind = sqlKind(sql), writes = /RowsChanged|edgesDeleted|edgesInserted|edgesUpdated/.test(kind);
    const before = writes ? total.get().n : 0, t = performance.now();
    const result = exec(sql); add(kind, performance.now() - t, writes ? total.get().n - before : 0); return result;
  };
  return { counters, restore() { db.prepare = prepare; db.exec = exec; } };
}

function edgeDigest(db, synthesized = null) {
  const where = synthesized === null ? '' : synthesized ? ` WHERE ${OWNED}` : ` WHERE NOT COALESCE((${OWNED}),0)`;
  return hashRows(db.prepare(`SELECT source,target,kind,metadata,line,col,provenance FROM main.edges${where}
    ORDER BY source,target,kind,IFNULL(line,-1),IFNULL(col,-1)`).iterate());
}

// The three readers changed by the publication work, as they were at 654a4a0f.
// Keep their historical predicates/chunk size and lack of ORDER BY here; using
// the candidate QueryBuilder for both sides would conceal a read regression.
function historicalBatchReaders(db) {
  const edge = row => {
    let metadata;
    if (row.metadata) { try { metadata = JSON.parse(row.metadata); } catch { /* legacy malformed base row */ } }
    return { source: row.source, target: row.target, kind: row.kind, metadata,
      line: row.line ?? undefined, column: row.col ?? undefined, provenance: row.provenance };
  };
  const batch = (column, ids, kinds) => {
    const unique = [...new Set(ids)], out = [];
    for (let i = 0; i < unique.length; i += 500) {
      const chunk = unique.slice(i, i + 500), params = [...chunk];
      let sql = `SELECT * FROM edges WHERE ${column} IN (${chunk.map(() => '?').join(',')})`;
      if (kinds?.length) { sql += ` AND kind IN (${kinds.map(() => '?').join(',')})`; params.push(...kinds); }
      for (const row of db.prepare(sql).all(...params)) out.push(edge(row));
    }
    return out;
  };
  return {
    getOutgoingEdgesFrom: (ids, kinds) => batch('source', ids, kinds),
    getIncomingEdgesTo: (ids, kinds) => batch('target', ids, kinds),
    findEdgesBetweenNodes(ids, kinds) {
      if (!ids.length) return [];
      const json = JSON.stringify(ids), params = [json, json];
      let sql = 'SELECT * FROM edges WHERE source IN (SELECT value FROM json_each(?)) AND target IN (SELECT value FROM json_each(?))';
      if (kinds?.length) { sql += ` AND kind IN (${kinds.map(() => '?').join(',')})`; params.push(...kinds); }
      return db.prepare(sql).all(...params).map(edge);
    },
  };
}

export function readProbes(filename, mode, options, createDatabase, QueryBuilder, BaselineQueryBuilder) {
  const db = createDatabase(filename, { readOnly: true }).db;
  db.exec('PRAGMA cache_size=-64000; PRAGMA temp_store=MEMORY; PRAGMA mmap_size=268435456');
  try {
    const prepare = db.prepare.bind(db), captured = new Map();
    db.prepare = sql => {
      const stmt = prepare(sql);
      if (/\bFROM edges WHERE (source|target) IN/i.test(sql)) {
        const all = stmt.all.bind(stmt);
        stmt.all = (...params) => {
          if (!captured.has(sql)) captured.set(sql, params);
          return all(...params);
        };
      }
      return stmt;
    };
    const queries = mode === 'baseline' && BaselineQueryBuilder ? new BaselineQueryBuilder(db) : new QueryBuilder(db);
    const batches = mode === 'baseline' && !BaselineQueryBuilder ? historicalBatchReaders(db) : queries;
    const sources = [], targets = [];
    for (let i = 0; i < options.probeCount; i++) {
      const edge = edgeAt(i * 997 % Math.max(options.baseEdges, options.synthEdges), options, false);
      sources.push(edge[0]); targets.push(edge[1]);
    }
    // Each large batch includes both hubs, plus deterministic unique IDs.
    // The second batch is a different range; 1000 IDs also exercises chunking.
    const groups = [0, Math.floor(options.nodes / 2)].map(start => {
      const ids = new Set([nodeId(0), nodeId(1)]);
      for (let i = 0; ids.size < Math.min(options.batchSize, options.nodes); i++) ids.add(nodeId((start + i) % options.nodes));
      return [...ids];
    });
    const definitions = [
      ['outgoing', sources, id => queries.getOutgoingEdges(id), true],
      ['incoming', targets, id => queries.getIncomingEdges(id), true],
      ['hubOutgoing', [nodeId(0)], id => queries.getOutgoingEdges(id), true],
      ['hubIncoming', [nodeId(1)], id => queries.getIncomingEdges(id), true],
      ['batchOutgoing', groups, ids => batches.getOutgoingEdgesFrom(ids), false],
      ['batchIncoming', groups, ids => batches.getIncomingEdgesTo(ids), false],
      ['between', groups, ids => batches.findEdgesBetweenNodes(ids), false],
      ['batchOutgoingCalls', groups, ids => batches.getOutgoingEdgesFrom(ids, ['calls']), false],
      ['batchIncomingCalls', groups, ids => batches.getIncomingEdgesTo(ids, ['calls']), false],
      ['betweenCalls', groups, ids => batches.findEdgesBetweenNodes(ids, ['calls']), false],
      ['batchOutgoingContains', groups, ids => batches.getOutgoingEdgesFrom(ids, ['contains']), false],
      ['batchIncomingContains', groups, ids => batches.getIncomingEdgesTo(ids, ['contains']), false],
      ['betweenContains', groups, ids => batches.findEdgesBetweenNodes(ids, ['contains']), false],
    ];
    const results = {};
    for (const [name, requests, read, canonical] of definitions) {
      const rounds = [];
      let fingerprint;
      for (let round = 0; round < 3; round++) {
        let elapsed = 0, count = 0;
        const ordered = createHash('sha256'), set = createHash('sha256');
        for (const request of requests) {
          const t = performance.now(), rows = read(request); elapsed += performance.now() - t;
          const encoded = rows.map(row => JSON.stringify(row)); count += rows.length;
          ordered.update(JSON.stringify(encoded)); set.update(JSON.stringify(encoded.sort()));
        }
        const current = { ordered: ordered.digest('hex'), set: set.digest('hex'), rows: count };
        if (fingerprint && JSON.stringify(current) !== JSON.stringify(fingerprint)) throw new Error(`${name} changed during repeated read probes`);
        fingerprint = current; rounds.push(elapsed);
      }
      results[name] = { queriesPerRound: requests.length, firstRoundMs: rounds[0], warmRoundMs: rounds.slice(1), canonical, ...fingerprint };
    }
    db.prepare = prepare;
    const plans = [...captured].map(([sql, params]) => ({ sql, parameterCount: params.length,
      details: prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params).map(row => row.detail) }));
    return { probes: results, plans };
  } finally { db.close(); }
}

async function runCase(filename, mode, options, percent, engine) {
  const stage = mode === 'baseline' ? baselineStage(filename, engine.createDatabase) : new engine.SynthesisStage(filename);
  try {
    const populated = populateStage(stage, options, percent);
    const settings = Object.fromEntries(['cache_size', 'temp_store', 'temp.cache_size', 'mmap_size']
      .map(pragma => [pragma, Object.values(stage.db.prepare(`PRAGMA ${pragma}`).get())[0]]));
    const progress = { calls: 0, phases: {} };
    let last;
    const observe = value => {
      if (last?.stage === value.stage && value.current < last.current) throw new Error(`Progress regressed in ${value.stage}`);
      if (value.current < 0 || value.total < 0 || value.current > value.total) throw new Error('Invalid publication gauge');
      progress.calls++;
      const now = performance.now();
      if (last && last.stage !== value.stage) progress.phases[last.stage].milliseconds = now - progress.phases[last.stage].startedAt;
      const phase = progress.phases[value.stage] ??= { calls: 0, firstCurrent: value.current, lastCurrent: 0, total: 0, startedAt: now, milliseconds: 0 };
      phase.calls++; phase.lastCurrent = value.current; phase.total = value.total;
      last = value;
    };
    const meter = instrument(stage.db), beforeMemory = process.memoryUsage(), t = performance.now();
    try { await stage.publish(undefined, mode === 'candidate-progress' ? observe : undefined); }
    finally { meter.restore(); }
    const milliseconds = performance.now() - t, afterMemory = process.memoryUsage();
    if (mode === 'candidate-progress' && last?.stage !== 'complete') throw new Error('Candidate did not report completed progress; build the new implementation first');
    const wal = `${filename}-wal`, walBytes = fs.existsSync(wal) ? fs.statSync(wal).size : 0;
    const edges = edgeDigest(stage.db), base = edgeDigest(stage.db, false);
    const inputs = hashRows(stage.db.prepare('SELECT file_path FROM main.synthesis_inputs ORDER BY file_path').iterate());
    const { probes: reads, plans: readPlans } = readProbes(filename, mode, options, engine.createDatabase, engine.QueryBuilder, engine.BaselineQueryBuilder);
    return { mode, percent, populated, settings, milliseconds, sql: meter.counters, walBytes, edges, base, inputs, reads, readPlans,
      progress: mode === 'candidate-progress' ? progress : null,
      memory: { before: beforeMemory, after: afterMemory, note: 'Snapshots, not peak memory; one process runs all cases.' } };
  } finally { stage.close(); }
}

function verifyPair(expected, actual) {
  for (const key of ['edges', 'base', 'inputs']) {
    if (JSON.stringify(expected[key]) !== JSON.stringify(actual[key])) throw new Error(`${actual.mode}: ${key} differs at ${actual.percent}% changed`);
  }
  const batchOrderMatches = {};
  for (const [name, probe] of Object.entries(expected.reads)) {
    const other = actual.reads[name];
    if (probe.set !== other.set || probe.rows !== other.rows || (probe.canonical && probe.ordered !== other.ordered)) {
      throw new Error(`${actual.mode}: ${name} logical read mismatch at ${actual.percent}% changed`);
    }
    if (!probe.canonical) batchOrderMatches[name] = probe.ordered === other.ordered;
  }
  return batchOrderMatches;
}

async function main() {
  const options = parseArgs(); if (!options) return;
  const require = createRequire(import.meta.url);
  const candidateFile = path.join(options.dist, 'db/synthesis-stage.js');
  const engine = { ...require(candidateFile), ...require(path.join(options.dist, 'db/sqlite-adapter.js')),
    ...require(path.join(options.dist, 'db/queries.js')) };
  if (options.baselineDist) engine.BaselineQueryBuilder = require(path.join(options.baselineDist, 'db/queries.js')).QueryBuilder;
  const schema = fs.readFileSync(path.join(options.dist, 'db/schema.sql'), 'utf8');
  fs.mkdirSync(options.tempRoot, { recursive: true });
  const directory = fs.mkdtempSync(path.join(options.tempRoot, 'codegraph-publish-bench-'));
  const report = { baseline: 'SynthesisStage constructor/publish SQL at 654a4a0f757b40b504aebca94904471b8dd7d7bc',
    runtime: process.version, candidateFile, candidateSha256: createHash('sha256').update(fs.readFileSync(candidateFile)).digest('hex'),
    candidateQueriesSha256: createHash('sha256').update(fs.readFileSync(path.join(options.dist, 'db/queries.js'))).digest('hex'),
    readBaseline: options.baselineDist ? { directory: options.baselineDist,
      sha256: createHash('sha256').update(fs.readFileSync(path.join(options.baselineDist, 'db/queries.js'))).digest('hex') }
      : { kind: 'copied SQL and equivalent decoder; use --baseline-dist for runtime/JIT performance claims' },
    parameters: options, fixtureDirectory: options.keep ? directory : null, template: null, results: [] };
  try {
    const template = path.join(directory, 'template.db');
    report.template = buildTemplate(template, schema, options);
    process.stdout.write(`${JSON.stringify({ event: 'fixture', ...report.template, runtime: process.version, parameters: options })}\n`);
    for (const percent of options.changes) {
      let reference;
      for (let iteration = 0; iteration < options.iterations; iteration++) {
        const modes = iteration % 2 === 0 ? options.modes : [...options.modes].reverse();
        for (const mode of modes) {
          const filename = path.join(directory, `case-${report.results.length}.db`);
          fs.copyFileSync(template, filename);
          const result = await runCase(filename, mode, options, percent, engine);
          if (JSON.stringify(result.base) !== JSON.stringify(report.template.baseHash)) throw new Error('Publication changed base edges');
          reference ??= result;
          result.batchOrderMatchesReference = verifyPair(reference, result);
          result.iteration = iteration;
          report.results.push(result);
          process.stdout.write(`${JSON.stringify({ event: 'result', mode, percent, iteration, milliseconds: result.milliseconds,
            walBytes: result.walBytes, writes: Object.fromEntries(Object.entries(result.sql).map(([key, value]) => [key, value.rowsChanged])),
            edges: result.edges.count, inputs: result.inputs.count, hashesMatch: true, batchOrderMatchesReference: result.batchOrderMatchesReference,
            readMs: Object.fromEntries(Object.entries(result.reads).map(([key, value]) => [key, { first: value.firstRoundMs, warm: value.warmRoundMs }])) })}\n`);
          if (!options.keep) fs.rmSync(filename, { force: true });
        }
      }
    }
    report.validation = 'All compared logical edge/input hashes and canonical/set read probes matched.';
  } catch (error) {
    report.error = error instanceof Error ? error.stack : String(error); throw error;
  } finally {
    if (options.output) {
      fs.mkdirSync(path.dirname(options.output), { recursive: true });
      fs.writeFileSync(options.output, `${JSON.stringify(report, null, 2)}\n`);
      process.stdout.write(`${JSON.stringify({ event: 'report', path: options.output, cases: report.results.length, error: report.error ?? null })}\n`);
    }
    if (!options.keep) fs.rmSync(directory, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(error instanceof Error ? error.stack : String(error)); process.exitCode = 1; });
}
