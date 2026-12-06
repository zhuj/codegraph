import { mkdtempSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { logWarn } from '../errors';
import { reportCurrentDirectory } from '../progress-activity';
import { createDatabase, type SqliteDatabase, type SqliteStatement } from './sqlite-adapter';
import { QueryBuilder } from './queries';
import { createYielder } from '../resolution/cooperative-yield';

// Ownership is independent of provenance: Go method containment is structural.
export const SYNTHESIZED_EDGE = "CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.synthesizedBy') END IS NOT NULL";

const EDGE_COLUMNS = 'source, target, kind, metadata, line, col, provenance';

function noBaseEdge(row: 'NEW' | 'incoming'): string {
  return `NOT EXISTS (
    SELECT 1 FROM main.edges WHERE source = ${row}.source AND target = ${row}.target
      AND kind = ${row}.kind AND IFNULL(line, -1) = IFNULL(${row}.line, -1)
      AND IFNULL(col, -1) = IFNULL(${row}.col, -1)
      AND NOT COALESCE((${SYNTHESIZED_EDGE}), 0)
  )`;
}

function stagedEdgeBatchSql(table: string, size: number): string {
  // The ordinal preserves first-wins conflicts and staged row IDs. The
  // identity index normalizes NULL coordinates without changing their payload.
  const values = Array.from({ length: size }, (_, i) => `(${i},?,?,?,?,?,?,?)`).join(',');
  return `WITH incoming(ordinal, ${EDGE_COLUMNS}) AS (VALUES ${values})
    INSERT OR IGNORE INTO ${table} (${EDGE_COLUMNS})
    SELECT ${EDGE_COLUMNS} FROM incoming WHERE ${noBaseEdge('incoming')} ORDER BY ordinal`;
}

export interface SynthesisPublishProgress {
  stage: 'waiting' | 'preparing' | 'comparing' | 'removing' | 'inserting' | 'inputs'
    | 'committing' | 'checkpointing' | 'complete';
  current: number;
  total: number;
}

const PUBLISH_BATCH_SIZE = 2000;
// Stay below SQLite's conservative parameter limit on every supported runtime.
const SNAPSHOT_BATCH_SIZE = 500;

interface IdPage { first: number | null; last: number | null; count: number }

/** Read actual rows, not numerical ID windows: a sparse ID is not a billion jobs. */
function idPages(db: SqliteDatabase, table: string): { first: SqliteStatement; after: SqliteStatement } {
  const projection = 'SELECT MIN(id) AS first, MAX(id) AS last, COUNT(*) AS count FROM';
  return {
    first: db.prepare(`${projection} (SELECT id FROM ${table} ORDER BY id LIMIT ${PUBLISH_BATCH_SIZE})`),
    after: db.prepare(`${projection} (SELECT id FROM ${table} WHERE id > ? ORDER BY id LIMIT ${PUBLISH_BATCH_SIZE})`),
  };
}

/** A private edge overlay: passes see base edges plus their new Go prerequisites. */
export class SynthesisStage {
  readonly db: SqliteDatabase;
  readonly queries: QueryBuilder;
  private readonly edgeTable: 'temp.synthesis_edges' | 'synthesis_stage.synthesis_edges';
  private scratchDir?: string;

  constructor(dbPath: string) {
    const schema = process.env.CODEGRAPH_SYNTHESIS_STAGE_DB === '1' ? 'synthesis_stage' : 'temp';
    this.edgeTable = `${schema}.synthesis_edges`;
    this.db = createDatabase(dbPath).db;
    try {
      this.db.pragma('busy_timeout = 5000');
      this.db.pragma('foreign_keys = ON');
      this.db.pragma('synchronous = NORMAL');
      this.db.pragma('wal_autocheckpoint = 0');
      // Publication touches several main B-trees. Match the ordinary connection's
      // finite cache instead of the raw SQLite default (~2 MiB). Large stages and
      // the ID-only reconciliation snapshot spill to disk, not a growing JS set.
      this.db.pragma('cache_size = -64000');
      this.db.pragma('temp_store = FILE');
      if (schema === 'synthesis_stage') {
        // SQLite requires an unqualified DML target in the TEMP trigger. On
        // this private connection only main could shadow the attached table.
        if (this.db.prepare(`SELECT 1 FROM main.sqlite_schema
          WHERE name = 'synthesis_edges' COLLATE NOCASE AND type IN ('table', 'view')`).get()) {
          throw new Error('Cannot attach synthesis stage: main.synthesis_edges would shadow the staging trigger target');
        }
        // Keep the stage on the index's filesystem, not the OS temp volume.
        this.scratchDir = mkdtempSync(resolve(dirname(dbPath), 'codegraph-synthesis-'));
        this.db.prepare('ATTACH DATABASE ? AS synthesis_stage').run(join(this.scratchDir, 'stage.db'));
        this.db.pragma('synthesis_stage.journal_mode = DELETE');
        this.db.pragma('synthesis_stage.cache_size = -8192');
      }
      this.db.exec(`
        CREATE TEMP TABLE synthesis_inputs (file_path TEXT PRIMARY KEY);
        CREATE TABLE ${this.edgeTable} (
          id INTEGER PRIMARY KEY, source TEXT, target TEXT, kind TEXT,
          metadata TEXT, line INTEGER, col INTEGER, provenance TEXT
        );
        CREATE UNIQUE INDEX ${schema}.synthesis_identity ON synthesis_edges
          (source, target, kind, IFNULL(line, -1), IFNULL(col, -1));
        CREATE INDEX ${schema}.synthesis_source ON synthesis_edges(source, kind);
        CREATE INDEX ${schema}.synthesis_target ON synthesis_edges(target, kind);
        CREATE TEMP TABLE synthesis_old_edges (id INTEGER PRIMARY KEY);
        CREATE TEMP VIEW edges AS
          SELECT * FROM main.edges WHERE NOT COALESCE((${SYNTHESIZED_EDGE}), 0)
          UNION ALL SELECT * FROM ${this.edgeTable};
        CREATE TEMP TRIGGER synthesis_insert INSTEAD OF INSERT ON edges BEGIN
          INSERT OR IGNORE INTO synthesis_edges (${EDGE_COLUMNS})
          SELECT NEW.source, NEW.target, NEW.kind, NEW.metadata, NEW.line, NEW.col, NEW.provenance
          WHERE ${noBaseEdge('NEW')};
        END;
      `);
      this.db.pragma('temp.cache_size = -8192');
      this.queries = new QueryBuilder(this.db, size => stagedEdgeBatchSql(this.edgeTable, size));
    } catch (error) {
      this.close();
      throw error;
    }
  }

  async publish(
    backpressure?: () => Promise<void> | null,
    onProgress?: (progress: SynthesisPublishProgress) => void,
  ): Promise<void> {
    const yieldToLoop = createYielder();
    const timing = !!process.env.CODEGRAPH_SYNTH_TIMINGS;
    let activePhase: SynthesisPublishProgress['stage'] | undefined;
    let phaseStarted = 0;
    const finishTiming = (): void => {
      if (timing && activePhase) {
        console.error(`[synth-publish-timing] ${activePhase}: ${Date.now() - phaseStarted}ms`);
      }
    };
    const report = (stage: SynthesisPublishProgress['stage'], current = 0, total = 0): void => {
      if (stage !== activePhase) {
        finishTiming();
        activePhase = stage;
        phaseStarted = timing ? Date.now() : 0;
      }
      onProgress?.({ stage, current, total });
    };

    let removed = 0;
    let inserted = 0;
    let oldCount = 0;
    let stagedCount = 0;
    let inputsRemoved = 0;
    let inputsInserted = 0;
    let inputsExamined = 0;
    report('waiting');
    await backpressure?.();
    reportCurrentDirectory('.');
    // Let observers render before a synchronous writer-lock wait or large count.
    await new Promise<void>((resolve) => setImmediate(resolve));
    // Keep the replacement atomic for readers. Checkpoints belong OUTSIDE this
    // transaction; yielding between statements does not make partial rows visible.
    this.db.exec('BEGIN IMMEDIATE');
    try {
      report('preparing');
      this.db.exec('DELETE FROM temp.synthesis_old_edges');
      if (onProgress) {
        oldCount = this.db.prepare(`SELECT COUNT(*) AS count FROM main.edges WHERE ${SYNTHESIZED_EDGE}`).get().count;
        report('preparing', 0, oldCount);
        // Drain this main-table cursor before deleting any main row. Only the
        // private TEMP snapshot changes while the cursor is open. JS retains at
        // most 500 integer IDs; the rest is a disk-backed SQLite table.
        const read = this.db.prepare(`SELECT id FROM main.edges WHERE ${SYNTHESIZED_EDGE}`);
        const arrays = read.rowsAsArrays() !== undefined;
        const insertIds = this.db.prepare(`INSERT INTO temp.synthesis_old_edges(id) VALUES ${Array(SNAPSHOT_BATCH_SIZE).fill('(?)').join(',')}`);
        const insertId = this.db.prepare('INSERT INTO temp.synthesis_old_edges(id) VALUES (?)');
        const ids: number[] = [];
        let copied = 0;
        for (const row of read.iterate()) {
          ids.push(arrays ? row[0] : row.id);
          if (ids.length === SNAPSHOT_BATCH_SIZE) {
            insertIds.run(...ids);
            copied += ids.length;
            ids.length = 0;
            if (copied % PUBLISH_BATCH_SIZE === 0) {
              report('preparing', copied, oldCount);
              const pause = yieldToLoop(); if (pause) await pause;
            }
          }
        }
        for (const id of ids) insertId.run(id);
        report('preparing', copied + ids.length, oldCount);
      } else {
        oldCount = this.db.prepare(`INSERT INTO temp.synthesis_old_edges(id)
          SELECT id FROM main.edges WHERE ${SYNTHESIZED_EDGE}`).run().changes;
      }

      // Compare exact payload as well as normalized identity. NULL and -1 share
      // an identity, but the stored coordinates and JSON bytes must still match
      // the freshly staged answer. Unchanged rows never touch the main indexes.
      const remove = this.db.prepare(`DELETE FROM main.edges WHERE id IN (
          SELECT id FROM temp.synthesis_old_edges WHERE id >= ? AND id <= ?
        ) AND NOT EXISTS (
          SELECT 1 FROM ${this.edgeTable} s
          WHERE s.source = main.edges.source AND s.target = main.edges.target
            AND s.kind = main.edges.kind
            AND IFNULL(s.line, -1) = IFNULL(main.edges.line, -1)
            AND IFNULL(s.col, -1) = IFNULL(main.edges.col, -1)
            AND s.line IS main.edges.line AND s.col IS main.edges.col
            AND s.metadata IS main.edges.metadata AND s.provenance IS main.edges.provenance
        )`);
      const oldPages = idPages(this.db, 'temp.synthesis_old_edges');
      report('comparing', 0, oldCount);
      let oldPage: IdPage = oldPages.first.get();
      let compared = 0;
      while (oldPage.count > 0) {
        removed += remove.run(oldPage.first, oldPage.last).changes;
        compared += oldPage.count;
        report('comparing', compared, oldCount);
        const pause = yieldToLoop(); if (pause) await pause;
        oldPage = oldPages.after.get(oldPage.last);
      }

      const insert = this.db.prepare(`INSERT OR IGNORE INTO main.edges
          (source, target, kind, metadata, line, col, provenance)
        SELECT source, target, kind, metadata, line, col, provenance
        FROM ${this.edgeTable} s WHERE id >= ? AND id <= ?
          AND NOT EXISTS (
            SELECT 1 FROM main.edges e
            WHERE e.source = s.source AND e.target = s.target AND e.kind = s.kind
              AND IFNULL(e.line, -1) = IFNULL(s.line, -1)
              AND IFNULL(e.col, -1) = IFNULL(s.col, -1)
          ) ORDER BY s.id`);
      const stagedPages = idPages(this.db, this.edgeTable);
      stagedCount = this.db.prepare(`SELECT COUNT(*) AS count FROM ${this.edgeTable}`).get().count;
      report('inserting', 0, stagedCount);
      let stagedPage: IdPage = stagedPages.first.get();
      let examined = 0;
      while (stagedPage.count > 0) {
        inserted += insert.run(stagedPage.first, stagedPage.last).changes;
        examined += stagedPage.count;
        report('inserting', examined, stagedCount);
        const pause = yieldToLoop(); if (pause) await pause;
        stagedPage = stagedPages.after.get(stagedPage.last);
      }

      // Keep input dependencies atomic with their edges, including negative
      // inputs. Preserve common paths and filter new paths through files: lazy
      // module directories and files removed during synthesis are not FK targets.
      const inputTotal = this.db.prepare(`SELECT
        (SELECT COUNT(*) FROM main.synthesis_inputs) +
        (SELECT COUNT(*) FROM temp.synthesis_inputs) AS count`).get().count;
      report('inputs', 0, inputTotal);
      for (const [table, write] of [
        ['main.synthesis_inputs', this.db.prepare(`DELETE FROM main.synthesis_inputs
          WHERE file_path >= ? AND file_path <= ? AND NOT EXISTS (
            SELECT 1 FROM temp.synthesis_inputs t WHERE t.file_path = main.synthesis_inputs.file_path)`)],
        ['temp.synthesis_inputs', this.db.prepare(`INSERT OR IGNORE INTO main.synthesis_inputs(file_path)
          SELECT file_path FROM temp.synthesis_inputs t WHERE file_path >= ? AND file_path <= ?
            AND EXISTS (SELECT 1 FROM main.files f WHERE f.path = t.file_path)
            AND NOT EXISTS (SELECT 1 FROM main.synthesis_inputs m WHERE m.file_path = t.file_path)`)],
      ] as const) {
        const first = this.db.prepare(`SELECT file_path FROM ${table} ORDER BY file_path LIMIT ${PUBLISH_BATCH_SIZE}`);
        const after = this.db.prepare(`SELECT file_path FROM ${table} WHERE file_path > ? ORDER BY file_path LIMIT ${PUBLISH_BATCH_SIZE}`);
        let paths = first.all() as Array<{ file_path: string }>;
        while (paths.length > 0) {
          const last = paths[paths.length - 1]!.file_path;
          const changed = write.run(paths[0]!.file_path, last).changes;
          if (table === 'main.synthesis_inputs') inputsRemoved += changed;
          else inputsInserted += changed;
          inputsExamined += paths.length;
          report('inputs', inputsExamined, inputTotal);
          const pause = yieldToLoop(); if (pause) await pause;
          paths = after.all(last) as Array<{ file_path: string }>;
        }
      }
      report('committing');
      const pause = yieldToLoop(); if (pause) await pause;
      this.db.exec('COMMIT');
    } catch (error) {
      // RAISE(ROLLBACK), disk exhaustion and some I/O errors can already have
      // ended the transaction. A failed cleanup must not hide the real error.
      try { this.db.exec('ROLLBACK'); } catch { /* Already rolled back, or closing will release it. */ }
      finishTiming();
      throw error;
    }
    report('checkpointing');
    await backpressure?.();
    if (timing) {
      console.error(`[synth-publish] old=${oldCount} staged=${stagedCount} retained=${oldCount - removed} removed=${removed} inserted=${inserted} inputs-removed=${inputsRemoved} inputs-inserted=${inputsInserted}`);
    }
    const processed = oldCount + stagedCount + inputsExamined;
    report('complete', processed, processed);
  }

  close(): void {
    this.db.close();
    if (this.scratchDir) {
      try {
        rmSync(this.scratchDir, { recursive: true, force: true });
        this.scratchDir = undefined;
      } catch (error) {
        // Unlinking disposable storage neither commits nor rolls back main.
        if (!(error instanceof Error)) throw error;
        logWarn('Could not remove synthesis scratch directory', { directory: this.scratchDir, error: error.message });
      }
    }
  }
}
