import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';
import { WASM_RUNTIME_FLAGS } from '../src/extraction/wasm-runtime-flags';

const BIN = path.resolve(__dirname, '../dist/bin/codegraph.js');

describe('codegraph sync reporting', () => {
  let testDir: string;

  beforeEach(async () => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-cli-sync-'));
    fs.writeFileSync(path.join(testDir, 'index.ts'), 'export function original() { return target(); }\nexport function target() { return 1; }');
    const cg = CodeGraph.initSync(testDir);
    try {
      await cg.indexAll();
    } finally {
      cg.destroy();
    }
  });

  afterEach(() => {
    fs.rmSync(testDir, { recursive: true, force: true });
  });

  function sync(quiet: boolean, flags: string[] = [], { preload, cwd }: { preload?: string; cwd?: string } = {}) {
    return spawnSync(process.execPath, [
      ...WASM_RUNTIME_FLAGS, ...(preload ? ['--require', preload] : []),
      BIN, 'sync', ...(cwd ? [] : [testDir]), ...(quiet ? ['--quiet'] : []), ...flags,
    ], {
      cwd,
      encoding: 'utf8',
      timeout: 30_000,
      env: {
        ...process.env,
        CODEGRAPH_TELEMETRY: '0', DO_NOT_TRACK: '1',
        CODEGRAPH_NO_PROMPT_HOOK: '1', CODEGRAPH_NO_DAEMON: '1',
        NODE_NO_WARNINGS: '1', NO_COLOR: '1',
      },
    });
  }

  it.each([false, true])('verifies unchanged-metadata edits when requested (quiet=%s)', async (quiet) => {
    const source = path.join(testDir, 'index.ts');
    const original = fs.readFileSync(source, 'utf8');
    const stamp = new Date('2020-01-01T00:00:00Z');
    fs.utimesSync(source, stamp, stamp);
    expect(sync(true).status).toBe(0);
    const before = fs.statSync(source);
    fs.writeFileSync(source, original.replace('original', 'modified'));
    fs.utimesSync(source, stamp, stamp);
    const after = fs.statSync(source);
    expect([after.size, after.mtimeMs]).toEqual([before.size, before.mtimeMs]);

    const result = sync(quiet, ['--verify-content']);

    expect(result.status, result.stderr || result.stdout).toBe(0);
    const cg = CodeGraph.openSync(testDir);
    try {
      expect(cg.searchNodes('original')).toHaveLength(0);
      expect(cg.searchNodes('modified')).toHaveLength(1);
    } finally {
      cg.destroy();
    }
  });

  it.each([
    { quiet: false, background: false, verify: true },
    { quiet: true, background: false, verify: true },
    { quiet: true, background: true, verify: true },
    { quiet: true, background: false, verify: false },
  ])('reports a source read failure according to sync options %j', ({ quiet, background, verify }) => {
    const source = path.join(testDir, 'index.ts');
    fs.writeFileSync(source, 'export function unreadableReplacement() {}');
    const preload = path.join(testDir, '.codegraph', 'fail-source-read.cjs');
    // Inject EIO for this one file in the compiled CLI process, independent of
    // effective UID and platform permission bits.
    fs.writeFileSync(preload, `
      const fs = require('node:fs');
      const open = fs.openSync;
      const targets = new Set(${JSON.stringify([source, fs.realpathSync(source)])});
      fs.openSync = function (file, ...args) {
        if (targets.has(file)) throw Object.assign(new Error('Injected source read failure'), { code: 'EIO' });
        return open(file, ...args);
      };
    `);
    if (background) {
      fs.writeFileSync(path.join(testDir, '.codegraph', 'config.yaml'), 'background: { intervalSeconds: 0.001 }\n');
    }

    const result = sync(quiet, [...(verify ? ['--verify-content'] : []), ...(background ? ['--background'] : [])], { preload });

    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr || result.stdout).toBe(verify ? 1 : 0);
    if (quiet) expect(result.stdout + result.stderr).toBe('');
    else {
      expect(result.stderr).toMatch(/verify.*index\.ts/i);
      expect(result.stdout).not.toMatch(/Already up to date|Done/);
    }
    const cg = CodeGraph.openSync(testDir);
    try {
      expect(cg.searchNodes('original')).toHaveLength(1);
      expect(cg.searchNodes('unreadableReplacement')).toHaveLength(0);
    } finally {
      cg.destroy();
    }
  });

  it.each([false, true])('reports pending-reference recovery (quiet=%s)', (quiet) => {
    for (const resolvable of [true, false]) {
      const cg = CodeGraph.openSync(testDir);
      try {
        const queries = (cg as unknown as { queries: import('../src/db/queries').QueryBuilder }).queries;
        const caller = cg.searchNodes('original').find(r => r.node.name === 'original')!.node;
        const target = cg.searchNodes('target').find(r => r.node.name === 'target')!.node;
        queries.db.prepare("DELETE FROM edges WHERE source = ? AND target = ? AND kind = 'calls'")
          .run(caller.id, target.id);
        queries.insertUnresolvedRef({
          fromNodeId: caller.id, referenceName: resolvable ? 'target' : 'missingTarget',
          referenceKind: 'calls', line: 1, column: 37, filePath: 'index.ts', language: 'typescript',
        });
      } finally {
        cg.destroy();
      }
      const recovered = sync(quiet);
      expect(recovered.error).toBeUndefined();
      expect(recovered.status).toBe(0);
      if (quiet) expect(recovered.stdout + recovered.stderr).toBe('');
      else {
        expect(recovered.stdout).not.toContain('Already up to date');
        expect(recovered.stdout).toContain(`Resolved ${resolvable ? 1 : 0} pending references`);
        if (!resolvable) expect(recovered.stdout).toContain('1 unresolved');
      }
      const unchanged = sync(quiet);
      expect(unchanged.status).toBe(0);
      if (quiet) expect(unchanged.stdout + unchanged.stderr).toBe('');
      else expect(unchanged.stdout).toContain('Already up to date');
    }
  });

  it.each([false, true])('reports contention and recovers after release (quiet=%s)', (quiet) => {
    fs.writeFileSync(path.join(testDir, 'index.ts'), 'export function changedUnderLock() { return 2; }');
    const lockPath = path.join(testDir, '.codegraph', 'codegraph.lock');
    fs.writeFileSync(lockPath, String(process.pid));

    const locked = sync(quiet);
    expect(locked.error).toBeUndefined();
    expect(locked.status).toBe(1);
    expect(locked.stdout + locked.stderr).not.toContain('Already up to date');
    if (quiet) {
      expect(locked.stdout + locked.stderr).toBe('');
    } else {
      expect(locked.stdout + locked.stderr).toMatch(/busy|lock/i);
      expect(locked.stdout + locked.stderr).toMatch(/retry/i);
    }
    expect(fs.readFileSync(lockPath, 'utf8')).toBe(String(process.pid));
    const before = CodeGraph.openSync(testDir);
    try {
      expect(before.searchNodes('changedUnderLock')).toHaveLength(0);
    } finally {
      before.destroy();
    }

    fs.unlinkSync(lockPath);
    const unlocked = sync(quiet);
    expect(unlocked.error).toBeUndefined();
    expect(unlocked.status).toBe(0);
    const after = CodeGraph.openSync(testDir);
    try {
      expect(after.searchNodes('changedUnderLock')).toHaveLength(1);
    } finally {
      after.destroy();
    }

    const unchanged = sync(quiet);
    expect(unchanged.status).toBe(0);
    if (quiet) expect(unchanged.stdout + unchanged.stderr).toBe('');
    else expect(unchanged.stdout).toContain('Already up to date');
  });

  it.each([false, true])('limits bare --local to the current directory in an ancestor workspace (quiet=%s)', (quiet) => {
    const cwd = path.join(testDir, 'packages', 'api');
    fs.mkdirSync(cwd, { recursive: true });
    fs.writeFileSync(path.join(cwd, 'new.ts'), 'export function localAddition() {}');
    fs.writeFileSync(path.join(testDir, 'index.ts'), 'export function outsideReplacement() {}');

    const result = sync(quiet, quiet ? ['--local'] : ['--local', '--verify-content'], { cwd });

    expect(result.status, result.stderr || result.stdout).toBe(0);
    const cg = CodeGraph.openSync(testDir, { readOnly: true });
    try {
      expect(cg.getNodesByName('localAddition')).toHaveLength(1);
      expect(cg.getNodesByName('original')).toHaveLength(1);
      expect(cg.getNodesByName('outsideReplacement')).toHaveLength(0);
    } finally {
      cg.destroy();
    }
  });

  it('updates only the selected subtree when files inside and outside it changed', () => {
    fs.mkdirSync(path.join(testDir, 'local'));
    fs.writeFileSync(path.join(testDir, 'local', 'new.ts'), 'export function localAddition() {}');
    fs.writeFileSync(path.join(testDir, 'index.ts'), 'export function outsideReplacement() {}');

    const manifest = path.join(testDir, 'package.json');
    fs.writeFileSync(manifest, JSON.stringify({ name: 'outside-manifest' }));
    const preload = path.join(testDir, '.codegraph', 'trace-outside-reads.cjs');
    fs.writeFileSync(preload, `
      const fs = require('node:fs');
      const path = require('node:path');
      const outside = new Set(${JSON.stringify(['index.ts', 'package.json'].map((file) => fs.realpathSync(path.join(testDir, file))))});
      const open = fs.openSync;
      fs.openSync = function (file, ...args) {
        if (typeof file === 'string' && outside.has(path.resolve(file))) process.stderr.write('unexpected outside read');
        return open(file, ...args);
      };
    `);

    const result = sync(true, ['--local', 'local'], { preload });

    expect(result.status, result.stderr || result.stdout).toBe(0);
    expect(result.stderr).not.toContain('unexpected outside read');
    const cg = CodeGraph.openSync(testDir, { readOnly: true });
    try {
      expect(cg.getNodesByName('localAddition')).toHaveLength(1);
      expect(cg.getNodesByName('original')).toHaveLength(1);
      expect(cg.getNodesByName('outsideReplacement')).toHaveLength(0);
    } finally {
      cg.destroy();
    }
  });

  it('links a local addition to its unchanged importer on the next plain sync', () => {
    fs.writeFileSync(path.join(testDir, 'index.ts'), [
      "import { lateTarget } from './local/new';",
      'export function importer() { return lateTarget(); }',
    ].join('\n'));
    expect(sync(true).status).toBe(0);
    fs.mkdirSync(path.join(testDir, 'local'));
    fs.writeFileSync(path.join(testDir, 'local', 'new.ts'), 'export function lateTarget() { return 1; }');
    const scoped = sync(false, ['--local', path.join(testDir, 'local')]);
    expect(scoped.status, scoped.stderr || scoped.stdout).toBe(0);
    expect(scoped.stdout).toContain('Run a plain codegraph sync to finish deferred linking');

    const result = sync(true);

    expect(result.status, result.stderr || result.stdout).toBe(0);
    const cg = CodeGraph.openSync(testDir, { readOnly: true });
    try {
      const [importer] = cg.getNodesByName('importer');
      expect(importer && cg.getCallees(importer.id).map(({ node }) => node.qualifiedName))
        .toContain('lateTarget');
    } finally {
      cg.destroy();
    }
  });

  it('refuses the project root as a local subtree without updating the index', () => {
    fs.writeFileSync(path.join(testDir, 'index.ts'), 'export function outsideReplacement() {}');

    const result = sync(false, ['--local', '.']);

    expect(result.status).toBe(1);
    expect(result.stderr + result.stdout).toContain('--local must name a subdirectory');
    const cg = CodeGraph.openSync(testDir, { readOnly: true });
    try {
      expect(cg.getNodesByName('outsideReplacement')).toHaveLength(0);
    } finally {
      cg.destroy();
    }
  });
});
