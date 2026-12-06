import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { CodeGraph } from '../src';
import { PHP_DOCUMENT_ROOT } from '../src/extraction/languages/php';

it('range-searches the rebuilt name index during fresh indexing without losing duplicate PHP includes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cg-php-document-root-plan-'));
  let graph: CodeGraph | undefined;
  try {
    writeFileSync(join(root, 'z.php'), `<?php
require ${PHP_DOCUMENT_ROOT} . '/first.php';
include ${PHP_DOCUMENT_ROOT} . '/first.php';
`);
    writeFileSync(join(root, 'a.php'), `<?php
require ${PHP_DOCUMENT_ROOT} . '/second.php';
require ${PHP_DOCUMENT_ROOT} . '/first.php';
require './unrelated.php';
`);
    graph = await CodeGraph.init(root, { index: false });
    const connection = graph['db'];
    const db = connection.getDb();
    const bulkLoad = vi.spyOn(connection, 'beginBulkParseLoad');
    const lookup = vi.spyOn(graph['queries'], 'getPhpDocumentRootIncludes');
    const prepare = db.prepare.bind(db);
    const plan: string[] = [];
    const prefix = `${PHP_DOCUMENT_ROOT}/`;
    vi.spyOn(db, 'prepare').mockImplementation((sql) => {
      if (sql.startsWith('SELECT file_path AS filePath, name FROM nodes') && sql.includes('name >= ?')) {
        for (const { detail } of prepare(`EXPLAIN QUERY PLAN ${sql}`).all(prefix, `${prefix}\uffff`)) {
          if (typeof detail === 'string') plan.push(detail);
        }
      }
      return prepare(sql);
    });

    const result = await graph.indexAll();

    expect(result.success, JSON.stringify(result.errors)).toBe(true);
    expect(bulkLoad).toHaveBeenCalledOnce();
    expect(lookup).toHaveReturnedWith([
      { filePath: 'a.php', name: `${prefix}first.php` },
      { filePath: 'z.php', name: `${prefix}first.php` },
      { filePath: 'z.php', name: `${prefix}first.php` },
      { filePath: 'a.php', name: `${prefix}second.php` },
    ]);
    expect(plan).toContainEqual(expect.stringMatching(/SEARCH nodes USING INDEX idx_nodes_name \(name>\? AND name<\?\)/));
  } finally {
    graph?.close();
    rmSync(root, { recursive: true, force: true });
  }
});
