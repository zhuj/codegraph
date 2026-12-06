import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { DatabaseConnection } from '../src/db';
import { QueryBuilder } from '../src/db/queries';
import { SynthesisStage } from '../src/db/synthesis-stage';
import type { Edge, EdgeKind } from '../src/types';

it.each(['main', 'overlay'] as const)('bounds Go embedding reads by source on %s without changing edges', (surface) => {
  const dir = mkdtempSync(join(tmpdir(), 'cg-go-embedding-plan-'));
  const connection = DatabaseConnection.initialize(join(dir, 'index.db'));
  let stage: SynthesisStage | undefined;
  try {
    const main = new QueryBuilder(connection.getDb());
    main.insertNodes(['Wrapper', 'Base', 'Reader', 'Other'].map(id => ({
      id, name: id, qualifiedName: id, kind: id === 'Reader' ? 'interface' : 'struct', language: 'go',
      filePath: 'types.go', startLine: 1, endLine: 1, startColumn: 0, endColumn: 1, updatedAt: 0,
    })));
    const base: Edge = { source: 'Wrapper', target: 'Base', kind: 'extends', line: 3, column: 2 };
    const stale: Edge = {
      source: 'Wrapper', target: 'Reader', kind: 'implements', line: 5, provenance: 'heuristic',
      metadata: { synthesizedBy: 'go-implements' },
    };
    const staged: Edge = {
      source: 'Base', target: 'Reader', kind: 'implements', line: 7, column: 4, provenance: 'heuristic',
      metadata: { synthesizedBy: 'go-implements' },
    };
    main.insertEdges([base, stale,
      { source: 'Wrapper', target: 'Reader', kind: 'contains' },
      { source: 'Other', target: 'Reader', kind: 'extends' },
    ]);
    if (surface === 'overlay') {
      stage = new SynthesisStage(connection.getPath());
      stage.queries.insertEdges([staged]);
    }
    const db = stage?.db ?? connection.getDb();
    const queries = stage?.queries ?? main;
    const sources = ['Wrapper', 'Base', ...Array.from({ length: 498 }, (_, i) => `Unmatched${i}`)];
    const kinds: EdgeKind[] = ['extends', 'implements'];
    const baseline = queries.getOutgoingEdgesFrom(sources, kinds, { ordered: true });
    const prepare = vi.spyOn(db, 'prepare');
    const result = queries.getOutgoingEdgesFrom(sources, kinds, { sourceBounded: true });
    const sql = prepare.mock.calls[0]?.[0];
    prepare.mockRestore();

    expect(baseline.map(({ source, target, kind }) => [source, target, kind])).toEqual(surface === 'overlay'
      ? [['Base', 'Reader', 'implements'], ['Wrapper', 'Base', 'extends']]
      : [['Wrapper', 'Base', 'extends'], ['Wrapper', 'Reader', 'implements']]);
    expect(result).toHaveLength(baseline.length);
    expect(result).toEqual(expect.arrayContaining(baseline));
    expect(sql).toBeDefined();
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...sources, ...kinds)
      .map(row => row.detail).join('\n');
    expect(plan).toMatch(/SEARCH .* USING INDEX idx_edges_(?:source_kind|identity) \(source=\?\)/);
    if (stage) expect(plan).toMatch(/SEARCH .* USING INDEX synthesis_source \(source=\?\)/);
  } finally {
    stage?.close();
    connection.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
