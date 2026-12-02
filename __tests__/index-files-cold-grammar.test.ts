import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { expect, it } from 'vitest';
import { WASM_RUNTIME_FLAGS } from '../src/extraction/wasm-runtime-flags';

it('indexes targeted files with cold effective WASM grammars after a compiled bulk index and reopen', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-index-files-cold-'));
  const dist = path.resolve(__dirname, '../dist');
  try {
    const result = spawnSync(process.execPath, [...WASM_RUNTIME_FLAGS, '-e', `
      const assert = require('node:assert/strict');
      const fs = require('node:fs');
      const path = require('node:path');
      const [dist, root] = process.argv.slice(1);
      const { default: CodeGraph } = require(path.join(dist, 'index.js'));
      const { isGrammarLoaded } = require(path.join(dist, 'extraction/grammars.js'));
      const write = (file, source) => fs.writeFileSync(path.join(root, file), source);

      (async () => {
        write('codegraph.json', JSON.stringify({ extensions: { '.custom': 'typescript' } }));
        write('api.custom', 'export function before() {}');
        const initial = CodeGraph.initSync(root);
        try {
          assert.equal((await initial.indexAll()).filesIndexed, 1);
          assert.equal(initial.searchNodes('before').length, 1);
        } finally {
          initial.destroy();
        }

        const reopened = CodeGraph.openSync(root);
        try {
          assert.equal(isGrammarLoaded('typescript'), false);
          assert.equal(isGrammarLoaded('tsx'), false);
          write('api.custom', 'export function after() {}');
          write('flow.js', '// @flow\\nexport function flowTyped(x: number): number { return x; }');

          const targeted = await reopened.indexFiles(['api.custom', 'flow.js']);

          assert.deepEqual(targeted.errors, []);
          assert.equal(targeted.filesIndexed, 2);
          assert.equal(reopened.searchNodes('before').length, 0);
          assert.equal(reopened.searchNodes('after').length, 1);
          assert.equal(reopened.searchNodes('flowTyped').length, 1);
          assert.equal(isGrammarLoaded('typescript'), true);
          assert.equal(isGrammarLoaded('tsx'), true);
          assert.equal(isGrammarLoaded('javascript'), false);
          assert.equal(isGrammarLoaded('python'), false);
        } finally {
          reopened.destroy();
        }
      })().catch(error => { console.error(error); process.exitCode = 1; });
    `, dist, root], {
      encoding: 'utf8',
      timeout: 25_000,
      env: { ...process.env, CODEGRAPH_KERNEL: '0', CODEGRAPH_PARSE_WORKERS: '2' },
    });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr || result.stdout).toBe(0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
