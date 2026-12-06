import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseConnection } from '../src/db';
import { SynthesisStage } from '../src/db/synthesis-stage';

let dir: string;
let connection: DatabaseConnection;
const stages: SynthesisStage[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cg stage's storage-"));
  const dbDir = join(dir, '.codegraph');
  mkdirSync(dbDir);
  connection = DatabaseConnection.initialize(join(dbDir, 'index.db'));
  vi.stubEnv('TMPDIR', dir);
  vi.stubEnv('TEMP', dir);
});

afterEach(() => {
  vi.unstubAllEnvs();
  for (const stage of stages.splice(0)) stage.close();
  connection.close();
  rmSync(dir, { recursive: true, force: true });
});

function openStage(): SynthesisStage {
  const stage = new SynthesisStage(connection.getPath());
  stages.push(stage);
  return stage;
}

it('keeps file-backed TEMP and does not attach a database by default', () => {
  vi.stubEnv('CODEGRAPH_SYNTHESIS_STAGE_DB', undefined);
  const stage = openStage();

  const databases: readonly { readonly name: string }[] = stage.db.prepare('PRAGMA database_list').all();

  expect(databases.map(row => row.name)).toEqual(['main', 'temp']);
  expect(stage.db.pragma('temp_store', { simple: true })).toBe(1);
  expect(stage.db.prepare("SELECT name FROM temp.sqlite_schema WHERE name = 'synthesis_edges'").get())
    .toEqual({ name: 'synthesis_edges' });
});

it('attaches staged edges beside the index rather than in OS temp and removes only its own scratch on close', () => {
  vi.stubEnv('CODEGRAPH_SYNTHESIS_STAGE_DB', '1');
  const dbDir = dirname(connection.getPath());
  const leftover = mkdtempSync(join(dbDir, 'codegraph-synthesis-'));
  const sentinel = join(leftover, 'stage.db');
  writeFileSync(sentinel, 'abandoned stage');
  const first = openStage();
  const second = openStage();

  const stageFile = (stage: SynthesisStage): string => {
    const databases: readonly { readonly name: string; readonly file: string }[] =
      stage.db.prepare('PRAGMA database_list').all();
    const scratch = databases.find(row => row.name === 'synthesis_stage');
    if (!scratch) throw new Error('Missing attached synthesis stage');
    expect(dirname(dirname(realpathSync(scratch.file)))).toBe(realpathSync(dbDir));
    expect(stage.db.prepare("SELECT name FROM synthesis_stage.sqlite_schema WHERE type = 'table'").all())
      .toEqual([{ name: 'synthesis_edges' }]);
    expect(stage.db.prepare("SELECT name FROM temp.sqlite_schema WHERE type = 'table' ORDER BY name").all())
      .toEqual([{ name: 'synthesis_inputs' }, { name: 'synthesis_old_edges' }]);
    return scratch.file;
  };
  const firstFile = stageFile(first);
  const secondFile = stageFile(second);
  expect(new Set([firstFile, secondFile, sentinel]).size).toBe(3);

  first.close();

  expect(existsSync(dirname(firstFile))).toBe(false);
  expect(existsSync(secondFile)).toBe(true);
  expect(existsSync(sentinel)).toBe(true);
  expect(existsSync(connection.getPath())).toBe(true);
});

it('refuses a main table that would shadow the scratch trigger target without leaving scratch behind', () => {
  vi.stubEnv('CODEGRAPH_SYNTHESIS_STAGE_DB', '1');
  connection.getDb().exec('CREATE TABLE main.SYNTHESIS_EDGES (id INTEGER PRIMARY KEY)');
  const dbDir = dirname(connection.getPath());
  const before = readdirSync(dbDir);

  expect(() => openStage()).toThrow(/synthesis_edges/i);

  expect(readdirSync(dbDir)).toEqual(before);
});
