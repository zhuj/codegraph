#!/usr/bin/env node
/**
 * Isolate read performance while developing publication's ordering fixes.
 * Requires a retained fixture from measure-synthesis-publication.mjs --keep;
 * opens it read-only and never rebuilds, republishes, or modifies that database.
 * Uses historical SQL/object rows versus the actual built QueryBuilder. Exact
 * edge sets must match; batch order intentionally changes to its canonical form.
 *
 * node scripts/benchmarks/measure-synthesis-publication.mjs --nodes 5000 \
 *   --base-edges 15000 --synth-edges 5000 --files 500 --iterations 1 \
 *   --modes baseline --changes 0 --keep --output /tmp/read-fixture.json
 * node scripts/benchmarks/measure-synthesis-reads.mjs \
 *   --fixture-report /tmp/read-fixture.json --baseline-dist /tmp/baseline-dist \
 *   --iterations 3 --output /tmp/reads.json
 *
 * The same commands work with the supported Bun runtime. Neither script runs a
 * build: compile the candidate separately before comparing it. These bounded
 * synthetic probes are not a prediction for a production graph or cold disk.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { readProbes } from './measure-synthesis-publication.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const help = `Usage: node scripts/benchmarks/measure-synthesis-reads.mjs --fixture-report FILE.json [options]
  --fixture-report FILE.json  Report from publication benchmark with --keep
  --dist PATH                 Built engine (default: repository dist)
  --baseline-dist PATH        Required actual historical QueryBuilder build
  --iterations N              Paired repetitions (default: 3; maximum: 10)
  --batch-size N              Override batch size (1..1000)
  --probe-count N             Override ordinary controls (1..256)
  --output FILE.json          Save diagnostics, timings and query plans
  --help                      Show help
The fixture is always read-only. Both baseline and candidate use the same DB.
`;

async function main() {
  const options = { report: null, dist: path.join(ROOT, 'dist'), baselineDist: null, iterations: 3, output: null };
  for (let i = 2; i < process.argv.length; i++) {
    const arg = process.argv[i];
    if (arg === '--help') { process.stdout.write(help); return; }
    const value = process.argv[++i];
    if (!value || value.startsWith('--')) throw new Error(`Missing value for ${arg}`);
    if (arg === '--fixture-report') options.report = path.resolve(value);
    else if (arg === '--dist') options.dist = path.resolve(value);
    else if (arg === '--baseline-dist') options.baselineDist = path.resolve(value);
    else if (arg === '--output') {
      if (!value.endsWith('.json')) throw new Error('--output must have a .json suffix');
      options.output = path.resolve(value);
    } else {
      const config = { '--iterations': ['iterations', 10], '--batch-size': ['batchSize', 1000], '--probe-count': ['probeCount', 256] }[arg];
      if (!config) throw new Error(`Unknown argument: ${arg}`);
      const n = Number(value);
      if (!Number.isSafeInteger(n) || n < 1 || n > config[1]) throw new Error(`${arg} must be 1..${config[1]}`);
      options[config[0]] = n;
    }
  }
  if (!options.report) throw new Error('--fixture-report is required');
  if (!options.baselineDist) throw new Error('--baseline-dist is required for an actual historical decoder/JIT comparison');
  const fixture = JSON.parse(fs.readFileSync(options.report, 'utf8'));
  const directory = fixture.fixtureDirectory;
  if (!directory || !path.basename(directory).startsWith('codegraph-publish-bench-')) throw new Error('The report must name a retained generated benchmark fixture');
  const index = fixture.results.findIndex(result => result.mode === 'baseline');
  if (index < 0) throw new Error('The retained fixture must include a baseline result');
  const filename = path.join(directory, `case-${index}.db`);
  if (!fs.statSync(filename).isFile()) throw new Error('The retained benchmark database is missing');
  const parameters = { ...fixture.parameters };
  if (options.batchSize !== undefined) parameters.batchSize = options.batchSize;
  if (options.probeCount !== undefined) parameters.probeCount = options.probeCount;
  const require = createRequire(import.meta.url);
  const { createDatabase } = require(path.join(options.dist, 'db/sqlite-adapter.js'));
  const { QueryBuilder } = require(path.join(options.dist, 'db/queries.js'));
  const { QueryBuilder: BaselineQueryBuilder } = require(path.join(options.baselineDist, 'db/queries.js'));
  const diagnostic = createDatabase(filename, { readOnly: true }).db;
  const statement = diagnostic.prepare('SELECT 1 AS probe');
  const arrayColumns = statement.rowsAsArrays();
  const runtime = { node: process.version, bun: process.versions.bun ?? null,
    sqlite: diagnostic.prepare('SELECT sqlite_version() AS version').get().version,
    arrayRowsSupported: arrayColumns !== undefined, arrayRow: statement.get() };
  diagnostic.close();
  const result = { fixtureReport: options.report, filename, runtime, parameters,
    baselineDirectory: options.baselineDist,
    baselineMetadata: fs.existsSync(path.join(options.baselineDist, 'baseline.json'))
      ? JSON.parse(fs.readFileSync(path.join(options.baselineDist, 'baseline.json'), 'utf8')) : null,
    baselineQueriesSha256: createHash('sha256').update(fs.readFileSync(path.join(options.baselineDist, 'db/queries.js'))).digest('hex'),
    candidateQueriesSha256: createHash('sha256').update(fs.readFileSync(path.join(options.dist, 'db/queries.js'))).digest('hex'), results: [] };
  let reference;
  for (let iteration = 0; iteration < options.iterations; iteration++) {
    for (const mode of iteration % 2 ? ['candidate', 'baseline'] : ['baseline', 'candidate']) {
      const measured = readProbes(filename, mode, parameters, createDatabase, QueryBuilder, BaselineQueryBuilder);
      reference ??= measured.probes;
      for (const [name, probe] of Object.entries(measured.probes)) {
        const before = reference[name];
        if (probe.rows !== before.rows || probe.set !== before.set || (probe.canonical && probe.ordered !== before.ordered)) {
          throw new Error(`${mode}: logical read mismatch for ${name}`);
        }
      }
      result.results.push({ iteration, mode, ...measured });
      process.stdout.write(`${JSON.stringify({ iteration, mode, runtime, reads: Object.fromEntries(Object.entries(measured.probes)
        .map(([name, probe]) => [name, { rows: probe.rows, first: probe.firstRoundMs, warm: probe.warmRoundMs }])) })}\n`);
    }
  }
  result.validation = 'Canonical reads and every batch result set matched on the same immutable fixture.';
  if (options.output) {
    fs.mkdirSync(path.dirname(options.output), { recursive: true });
    fs.writeFileSync(options.output, `${JSON.stringify(result, null, 2)}\n`);
  }
}

main().catch(error => { console.error(error instanceof Error ? error.stack : String(error)); process.exitCode = 1; });
