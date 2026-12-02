import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DatabaseConnection, type SqliteDatabase } from '../src/db';
import { CURRENT_SCHEMA_VERSION, getCurrentVersion, getMigrationHistory, runMigrations } from '../src/db/migrations';
import { QueryBuilder } from '../src/db/queries';
import type { FileRecord, Node } from '../src/types';

const variants = [
  { name: 'upstream v16', version: 16, bulkInputs: false, objectMembers: false },
  { name: 'upstream v17', version: 17, bulkInputs: false, objectMembers: true },
  { name: 'custom v17', version: 17, bulkInputs: true, objectMembers: false },
] as const;
type Variant = typeof variants[number];

const FILE: FileRecord = {
  path: 'src/settings.ts', contentHash: 'original-hash', language: 'typescript',
  size: 120, modifiedAt: 123, indexedAt: 456, nodeCount: 1, generated: true,
};
const BULK_PROOF = 'previous-compatible-extraction';

function node(id: string, names?: string): Node {
  return {
    id, kind: 'constant', name: id, qualifiedName: id, filePath: FILE.path,
    language: 'typescript', startLine: 1, endLine: 10, startColumn: 0, endColumn: 1,
    isExported: true, updatedAt: 123,
    ...(names ? { objectMembers: { names, lines: '2' } } : {}),
  };
}

function hasSchema(db: SqliteDatabase, name: string): boolean {
  return Boolean(db.prepare('SELECT 1 FROM sqlite_master WHERE name = ?').get(name));
}

function snapshot(db: SqliteDatabase) {
  return {
    schema: db.prepare('SELECT type, name, sql FROM sqlite_master ORDER BY type, name').all(),
    nodes: db.prepare('SELECT * FROM nodes ORDER BY id').all(),
    files: db.prepare('SELECT * FROM files ORDER BY path').all(),
    metadata: db.prepare('SELECT * FROM project_metadata ORDER BY key').all(),
    members: hasSchema(db, 'object_members')
      ? db.prepare('SELECT * FROM object_members ORDER BY id').all() : [],
    history: getMigrationHistory(db),
  };
}

function expectUnifiedSchema(db: SqliteDatabase): void {
  expect(getCurrentVersion(db)).toBe(CURRENT_SCHEMA_VERSION);
  const columns = db.prepare('PRAGMA table_info(files)').all() as Array<{ name: string }>;
  expect(columns.filter(({ name }) => name === 'bulk_extraction_inputs')).toHaveLength(1);
  for (const name of [
    'idx_files_python_path', 'object_members', 'object_members_fts',
    'object_members_ai', 'object_members_ad',
  ]) expect(hasSchema(db, name), name).toBe(true);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
}

/** Both histories must support the new writes, not just report version 18. */
function exerciseNewWrites(db: SqliteDatabase): void {
  const queries = new QueryBuilder(db);
  queries.upsertFile({ ...FILE, bulkExtractionInputs: 'new-proof' });
  expect(queries.getAllFilesWithBulkInputs().find((file) => file.path === FILE.path)?.bulkExtractionInputs)
    .toBe('new-proof');
  // An ordinary sync cannot leave an older bulk-extraction proof on its row.
  queries.upsertFile({ ...FILE, contentHash: 'synced-hash' });
  expect(queries.getAllFilesWithBulkInputs().find((file) => file.path === FILE.path)?.bulkExtractionInputs)
    .toBeUndefined();

  queries.insertNode(node('singleOwner', 'first.Member'));
  queries.insertNodes([node('batchOwner', 'batch.Member')]);
  const first = queries.findObjectMembers('firstMember');
  expect(first.map(({ node }) => node.name)).toEqual(['firstMember']);
  expect(queries.getNodeById(first[0].node.id)?.name).toBe('firstMember');
  expect(queries.findObjectMembers('batchMember').map(({ node }) => node.name)).toEqual(['batchMember']);

  // INSERT OR REPLACE cascades the old member list and its FTS entry away.
  queries.insertNode(node('singleOwner', 'replacement.Member'));
  expect(queries.findObjectMembers('firstMember')).toEqual([]);
  expect(queries.findObjectMembers('replacementMember').map(({ node }) => node.name))
    .toEqual(['replacementMember']);
  queries.insertNodes([node('batchOwner', 'updated.Batch')]);
  expect(queries.findObjectMembers('batchMember')).toEqual([]);
  expect(queries.findObjectMembers('updatedBatch').map(({ node }) => node.name)).toEqual(['updatedBatch']);

  queries.deleteNode('singleOwner');
  queries.deleteNode('batchOwner');
  expect(queries.findObjectMembers('replacementMember')).toEqual([]);
  expect(queries.findObjectMembers('updatedBatch')).toEqual([]);
  expect(db.prepare("SELECT COUNT(*) AS n FROM object_members WHERE owner IN ('singleOwner', 'batchOwner')").get())
    .toEqual({ n: 0 });
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
}

describe('schema 18 reconciles the upstream and custom schema 17 histories', () => {
  let directory: string;
  let dbPath: string;
  let connection: DatabaseConnection | undefined;

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-schema17-'));
    dbPath = path.join(directory, 'index.db');
  });

  afterEach(() => {
    connection?.close();
    connection = undefined;
    fs.rmSync(directory, { recursive: true, force: true });
  });

  function legacy(variant: Variant) {
    connection = DatabaseConnection.initialize(dbPath);
    const db = connection.getDb();
    const queries = new QueryBuilder(db);
    queries.upsertFile({ ...FILE, ...(variant.bulkInputs ? { bulkExtractionInputs: BULK_PROOF } : {}) });
    queries.upsertFile({ ...FILE, path: 'src/helper.py', language: 'python', generated: false, nodeCount: 0 });
    queries.insertNode(node('legacyOwner', variant.objectMembers ? 'retained.Member' : undefined));
    queries.setMetadata('fixture', 'preserve this value');

    // Model each real historical schema, rather than only rewinding its version.
    if (!variant.objectMembers) {
      db.exec(`
        DROP TRIGGER object_members_ai;
        DROP TRIGGER object_members_ad;
        DROP TABLE object_members_fts;
        DROP TABLE object_members;
      `);
    }
    if (!variant.bulkInputs) {
      db.exec(`
        DROP INDEX idx_files_python_path;
        ALTER TABLE files DROP COLUMN bulk_extraction_inputs;
      `);
    }
    db.exec(`
      DELETE FROM schema_versions WHERE version >= 17;
      INSERT OR IGNORE INTO schema_versions(version, applied_at, description) VALUES (16, 160, 'historical v16');
    `);
    if (variant.version === 17) {
      const description = variant.bulkInputs
        ? 'Record bulk extraction inputs and index Python source paths'
        : 'Add object_members: the names of object-literal members that have no node, for search by name (#3408)';
      db.prepare('INSERT INTO schema_versions(version, applied_at, description) VALUES (17, 170, ?)').run(description);
    }

    const before = snapshot(db);
    const files = queries.getAllFiles();
    connection.close();
    connection = undefined;
    return { before, files };
  }

  it.each(variants)('upgrades $name without losing graph rows or its migration history', (variant) => {
    const { before, files } = legacy(variant);
    connection = DatabaseConnection.open(dbPath);
    const db = connection.getDb();
    const queries = new QueryBuilder(db);
    expectUnifiedSchema(db);
    expect(db.prepare('SELECT * FROM nodes ORDER BY id').all()).toEqual(before.nodes);
    expect(queries.getAllFiles()).toEqual(files);
    expect(db.prepare('SELECT * FROM project_metadata ORDER BY key').all()).toEqual(before.metadata);
    expect(db.prepare('SELECT * FROM object_members ORDER BY id').all()).toEqual(before.members);
    expect(getMigrationHistory(db).filter(({ version }) => version <= variant.version)).toEqual(before.history);
    expect(queries.getAllFilesWithBulkInputs().find((file) => file.path === FILE.path)?.bulkExtractionInputs)
      .toBe(variant.bulkInputs ? BULK_PROOF : undefined);
    expect(queries.findObjectMembers('retainedMember').map(({ node }) => node.name))
      .toEqual(variant.objectMembers ? ['retainedMember'] : []);

    exerciseNewWrites(db);
    const migrated = snapshot(db);
    // Another opener can have read v16/v17 before this opener committed v18.
    runMigrations(db, variant.version);
    runMigrations(db, CURRENT_SCHEMA_VERSION);
    expect(snapshot(db)).toEqual(migrated);
    connection.close();
    connection = DatabaseConnection.open(dbPath);
    expect(snapshot(connection.getDb())).toEqual(migrated);
  });

  it('creates both sets of structures in a fresh database and reopens it unchanged', () => {
    connection = DatabaseConnection.initialize(dbPath);
    expectUnifiedSchema(connection.getDb());
    exerciseNewWrites(connection.getDb());
    const before = snapshot(connection.getDb());
    connection.close();
    connection = DatabaseConnection.open(dbPath);
    expect(snapshot(connection.getDb())).toEqual(before);
  });

  it.each(variants)('reads $name without migrating or requiring missing optional tables', (variant) => {
    const { before, files } = legacy(variant);
    connection = DatabaseConnection.open(dbPath, { readOnly: true });
    const queries = new QueryBuilder(connection.getDb());
    expect(connection.readOnly).toBe(true);
    expect(getCurrentVersion(connection.getDb())).toBe(variant.version);
    expect(queries.getAllFiles()).toEqual(files);
    expect(queries.getNodeById('legacyOwner')?.name).toBe('legacyOwner');
    expect(queries.getAllFilesWithBulkInputs().find((file) => file.path === FILE.path)?.bulkExtractionInputs)
      .toBe(variant.bulkInputs ? BULK_PROOF : undefined);
    expect(queries.findObjectMembers('retainedMember').map(({ node }) => node.name))
      .toEqual(variant.objectMembers ? ['retainedMember'] : []);
    expect(snapshot(connection.getDb())).toEqual(before);
  });
});
