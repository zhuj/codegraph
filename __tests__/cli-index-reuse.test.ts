import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { WASM_RUNTIME_FLAGS } from '../src/extraction/wasm-runtime-flags';
import { FileLock } from '../src/utils';

const BIN = path.resolve(__dirname, '../dist/bin/codegraph.js');
const STABLE = 'source/stable.ts';
const EDITED = 'source/edited.ts';
const SENTINEL = 'reuse_fixture_sentinel';
const INDEXED_AT = 1;

describe('codegraph index --reuse', () => {
  let fixture: string;
  let root: string;
  let indexDir: string;

  function run(cwd: string, ...args: string[]) {
    const result = spawnSync(process.execPath, [...WASM_RUNTIME_FLAGS, BIN, ...args], {
      cwd,
      encoding: 'utf8',
      timeout: 25_000,
      env: {
        ...process.env,
        HOME: fixture,
        USERPROFILE: fixture,
        GIT_CEILING_DIRECTORIES: fixture,
        CODEGRAPH_DIR: '.codegraph',
        CODEGRAPH_NO_DAEMON: '1',
        CODEGRAPH_NO_UPDATE_CHECK: '1',
        CODEGRAPH_TELEMETRY: '0',
        NO_COLOR: '1',
      },
    });
    if (result.error) throw result.error;
    return { status: result.status, output: result.stdout + result.stderr, stdout: result.stdout };
  }

  function index(cwd: string, ...args: string[]) {
    return run(cwd, 'index', '--reuse', '--quiet', ...args);
  }

  function database<T>(fn: (db: DatabaseSync) => T, readOnly = true): T {
    const db = new DatabaseSync(path.join(indexDir, 'codegraph.db'), { readOnly });
    try { return fn(db); } finally { db.close(); }
  }

  function fileRow(file: string) {
    return database(db => db.prepare('SELECT * FROM files WHERE path = ?').get(file));
  }

  function metadata(key: string) {
    return database(db => db.prepare('SELECT value FROM project_metadata WHERE key = ?').get(key)?.value);
  }

  function expectSearch(symbol: string, file?: string) {
    const result = run(root, 'query', symbol, '--json');
    expect(result.status, result.output).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(file === undefined ? [] : [
      expect.objectContaining({ node: expect.objectContaining({ name: symbol, filePath: file }) }),
    ]);
  }

  function editSource() {
    fs.writeFileSync(path.join(root, EDITED), 'export function nextSymbol() { return 3; }\n');
  }

  function expectNoCliLocks() {
    for (const lock of ['writer.pid', 'rebuild.pid']) {
      expect(fs.existsSync(path.join(indexDir, lock))).toBe(false);
    }
  }

  beforeEach(() => {
    fixture = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-index-reuse-')));
    root = path.join(fixture, 'project');
    indexDir = path.join(root, '.codegraph');
    fs.mkdirSync(path.join(root, 'source'), { recursive: true });
    fs.mkdirSync(path.join(root, 'child'));
    fs.writeFileSync(path.join(root, STABLE), 'export function stableSymbol() { return 1; }\n');
    fs.writeFileSync(path.join(root, EDITED), 'export function oldSymbol() { return 2; }\n');
    const initialized = run(root, 'init', '--yes', '--scan-directory', 'source');
    expect(initialized.status, initialized.output).toBe(0);
    database(db => {
      db.prepare('INSERT INTO project_metadata(key, value, updated_at) VALUES (?, ?, ?)').run(SENTINEL, 'same database', INDEXED_AT);
      // Mark existing extraction without depending on two runs landing in different milliseconds.
      db.prepare('UPDATE files SET indexed_at = ?').run(INDEXED_AT);
    }, false);
    expect(fileRow(STABLE)?.indexed_at).toBe(INDEXED_AT);
    expect(fileRow(EDITED)?.indexed_at).toBe(INDEXED_AT);
  });

  afterEach(() => fs.rmSync(fixture, { recursive: true, force: true }));

  it('preserves file rows and database metadata on a compatible no-op scan', () => {
    const before = [fileRow(STABLE), fileRow(EDITED)];

    const result = index(root);

    expect(result.status, result.output).toBe(0);
    expect([fileRow(STABLE), fileRow(EDITED)]).toEqual(before);
    expect(metadata(SENTINEL)).toBe('same database');
  });

  it('keeps an unchanged row while replacing searchable symbols after a sparse edit', () => {
    const stable = fileRow(STABLE);
    expectSearch('oldSymbol', EDITED);
    editSource();

    const result = index(root);

    expect(result.status, result.output).toBe(0);
    expect(fileRow(STABLE)).toEqual(stable);
    expect(fileRow(EDITED)?.indexed_at).toBeGreaterThan(INDEXED_AT);
    expect(metadata(SENTINEL)).toBe('same database');
    expectSearch('nextSymbol', EDITED);
    expectSearch('oldSymbol');
  });

  it('re-extracts all files in the same database when extraction compatibility is unproven', () => {
    expect(metadata('bulk_extraction_inputs')).toEqual(expect.any(String));
    database(db => db.prepare('DELETE FROM project_metadata WHERE key = ?').run('bulk_extraction_inputs'), false);

    const result = index(root);

    expect(result.status, result.output).toBe(0);
    expect(fileRow(STABLE)?.indexed_at).toBeGreaterThan(INDEXED_AT);
    expect(fileRow(EDITED)?.indexed_at).toBeGreaterThan(INDEXED_AT);
    expect(metadata(SENTINEL)).toBe('same database');
  });

  it('refuses --reuse and --resume together before either can modify the index', () => {
    database(db => {
      db.prepare('UPDATE project_metadata SET value = ? WHERE key = ?').run('indexing', 'index_state');
      db.prepare(`INSERT OR REPLACE INTO project_metadata (key, value, updated_at)
        SELECT 'indexing_with_extraction_version', value, updated_at
        FROM project_metadata WHERE key = 'indexed_with_extraction_version'`).run();
    }, false);
    editSource();

    const result = index(root, '--resume');

    expect(result.status, result.output).toBe(1);
    expect(result.output).toMatch(/(?:--reuse.*--resume|--resume.*--reuse)/s);
    expect(result.output).toMatch(/cannot combine|cannot be used|conflict|mutually exclusive/i);
    expect(metadata('index_state')).toBe('indexing');
    expect(metadata(SENTINEL)).toBe('same database');
    expect(fileRow(EDITED)?.indexed_at).toBe(INDEXED_AT);
    expectNoCliLocks();
    expect(fs.existsSync(path.join(indexDir, 'codegraph.lock'))).toBe(false);
  });

  it('does not take over the workspace lock or replace the database', () => {
    editSource();
    const lockPath = path.join(indexDir, 'codegraph.lock');
    const lock = new FileLock(lockPath);
    lock.acquire();
    try {
      const result = index(root);

      expect(result.status, result.output).toBe(1);
      expect(result.output).toMatch(/file lock|database is locked/i);
      expect(fs.readFileSync(lockPath, 'utf8')).toBe(String(process.pid));
      expect(metadata(SENTINEL)).toBe('same database');
      expect(fileRow(EDITED)?.indexed_at).toBe(INDEXED_AT);
      expectNoCliLocks();
    } finally { lock.release(); }
  });

  it('scans the existing workspace from a nested cwd without enrolling it', () => {
    const child = path.join(root, 'child');
    fs.writeFileSync(path.join(child, 'entry.ts'), 'export function excludedSymbol() {}\n');
    const workspace = path.join(indexDir, 'config.yaml');
    const before = fs.readFileSync(workspace, 'utf8');
    editSource();

    const result = index(child);

    expect(result.status, result.output).toBe(0);
    expect(fs.readFileSync(workspace, 'utf8')).toBe(before);
    expect(fs.existsSync(path.join(child, '.codegraph'))).toBe(false);
    expect(fileRow('child/entry.ts')).toBeUndefined();
    expect(metadata(SENTINEL)).toBe('same database');
    expectSearch('nextSymbol', EDITED);
  });

  it('refuses an explicit uninitialized child instead of scanning its ancestor', () => {
    const child = path.join(root, 'child');
    editSource();

    const result = index(root, child);

    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain(`not initialized in ${child}`);
    expect(metadata(SENTINEL)).toBe('same database');
    expect(fileRow(EDITED)?.indexed_at).toBe(INDEXED_AT);
    expect(fs.existsSync(path.join(child, '.codegraph'))).toBe(false);
  });
});
