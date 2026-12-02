import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import CodeGraph from '../src/index';
import type { IndexResult } from '../src/extraction';
import { FileLock } from '../src/utils';

describe('rebuild writer-lock lifetime', () => {
  let root: string;
  let graph: CodeGraph | undefined;
  const lockPath = () => path.join(root, '.codegraph', 'codegraph.lock');

  function expectLocked(): void {
    const contender = new FileLock(lockPath());
    try { expect(() => contender.acquire()).toThrow(/database is locked/); }
    finally { contender.release(); }
  }

  function expectReleased(): void {
    expect(fs.existsSync(lockPath())).toBe(false);
    const contender = new FileLock(lockPath());
    try { expect(() => contender.acquire()).not.toThrow(); }
    finally { contender.release(); }
  }

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-recreate-lock-'));
    fs.writeFileSync(path.join(root, 'entry.ts'), 'export function retainedSymbol() { return 1; }\n');
    graph = CodeGraph.initSync(root);
    expect((await graph.indexAll()).success).toBe(true);
    graph.close();
    graph = undefined;
  });

  afterEach(() => {
    graph?.close();
    graph = undefined;
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('hands the acquired rebuild lock to the first index and supports another index afterward', async () => {
    graph = await CodeGraph.recreate(root);
    expectLocked();
    expect((await graph.indexAll({ onProgress: () => expectLocked() })).success).toBe(true);
    expectReleased();
    expect((await graph.indexAll()).success).toBe(true);
    expectReleased();
    expect(graph.searchNodes('retainedSymbol')).toHaveLength(1);
  });

  it('releases the handed-off lock when closed without indexing', async () => {
    graph = await CodeGraph.recreate(root);
    expectLocked();
    graph.close();
    graph = undefined;
    expectReleased();
  });

  it('keeps both scoped modes locked across repeated indexing and invalidates the callback afterward', async () => {
    for (const withIndex of [CodeGraph.withRecreatedIndex, CodeGraph.withInPlaceIndex]) {
      let escaped: (() => Promise<IndexResult>) | undefined;
      await withIndex(root, async (_graph, index) => {
        escaped = index;
        expectLocked();
        expect((await index()).success).toBe(true);
        expectLocked();
        expect((await index()).success).toBe(true);
        expectLocked();
      });
      expectReleased();
      await expect(escaped!()).rejects.toThrow(/outside its writer lock scope/);
    }
  });

  it('waits for indexing started by a callback that throws before releasing its lock', async () => {
    let pending: Promise<IndexResult> | undefined;
    let finished = false;
    await expect(CodeGraph.withRecreatedIndex(root, async (_graph, index) => {
      pending = index({ onProgress: () => expectLocked() });
      void pending.then(() => { finished = true; });
      throw new Error('callback failed');
    })).rejects.toThrow('callback failed');
    expect(finished).toBe(true);
    expect((await pending!).success).toBe(true);
    expectReleased();
    graph = CodeGraph.openSync(root);
    expect(graph.searchNodes('retainedSymbol')).toHaveLength(1);
  });

  it('preserves the existing database and releases the lock when workspace configuration is invalid', async () => {
    const dbPath = path.join(root, '.codegraph', 'codegraph.db');
    const before = fs.readFileSync(dbPath);
    fs.writeFileSync(path.join(root, '.codegraph', 'config.yaml'), 'directories: [unterminated\n');
    await expect(CodeGraph.recreate(root)).rejects.toThrow();
    expect(fs.readFileSync(dbPath)).toEqual(before);
    expectReleased();
  });
});
