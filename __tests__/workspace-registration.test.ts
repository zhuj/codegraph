import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph, DatabaseConnection, FileLock, LockUnavailableError } from '../src';
import { scanDirectoryAsync, type IndexProgress } from '../src/extraction';
import { Mutex } from '../src/utils';
import { registerWorkspace as register } from '../src/workspace-registration';
import { loadScanDirectories } from '../src/workspace-config';

vi.mock('fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('fs')>();
  return { ...fs, openSync: vi.fn(fs.openSync), readdirSync: vi.fn(fs.readdirSync) };
});

vi.mock('child_process', async (importOriginal) => {
  const childProcess = await importOriginal<typeof import('child_process')>();
  return { ...childProcess, spawnSync: vi.fn(childProcess.spawnSync) };
});

describe('workspace registration', () => {
  let temp: string;
  let root: string;
  const deep = 'packages/group/new-app';
  const target = `${deep}/target.ts`;
  const kept = 'kept/caller.ts';

  function write(relative: string, content: string): string {
    const file = path.join(root, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    return file;
  }

  function config(contents: string): void {
    write('.codegraph/config.yaml', contents);
  }

  async function index(): Promise<void> {
    const graph = CodeGraph.initSync(root);
    try { expect((await graph.indexAll()).success).toBe(true); }
    finally { graph.close(); }
  }

  function inspect<T>(read: (graph: CodeGraph) => T): T {
    const graph = CodeGraph.openSync(root, { readOnly: true });
    try { return read(graph); }
    finally { graph.close(); }
  }

  const callersOfTarget = (graph: CodeGraph) => graph.searchNodes('newTarget')
    .filter(({ node }) => node.filePath === target && node.name === 'newTarget')
    .flatMap(({ node }) => graph.getCallers(node.id).map((caller) => caller.node.name));

  beforeEach(() => {
    temp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cg-workspace-register-')));
    vi.stubEnv('HOME', temp);
    vi.stubEnv('USERPROFILE', temp);
    root = path.join(temp, 'workspace');
    fs.mkdirSync(root);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetAllMocks();
    fs.rmSync(temp, { recursive: true, force: true });
  });

  it('initializes an empty root without walking an explicitly empty selection', async () => {
    config('directories: []\n');
    write('unselected/unselected.ts', 'export function unselected() {}\n');
    vi.mocked(fs.readdirSync).mockClear();
    expect(await scanDirectoryAsync(root)).toEqual([]);
    expect(vi.mocked(fs.readdirSync).mock.calls.map(([dir]) => dir)).not.toContain(root);

    await expect(register(root)).resolves.toMatchObject({
      workspaceRoot: root, directory: '.', initialized: true, filesAdded: 0, filesModified: 0,
    });
    expect(inspect((graph) => graph.getIndexState())).toBe('complete');
    expect(inspect((graph) => graph.searchNodes('unselected'))).toEqual([]);
    expect(loadScanDirectories(root)).toEqual([]);
  });

  it('initializes the existing config-only workspace without indexing other configured directories', async () => {
    config('directories: [kept]\n');
    write(kept, 'export function outsideSelection() {}\n');
    write(target, 'export function newTarget() {}\n');

    await expect(register(path.join(root, deep), { allowInitialize: false })).rejects.toThrow(/init/i);
    await expect(register(path.join(root, deep))).resolves.toMatchObject({
      workspaceRoot: root, directory: deep, initialized: true, added: true, filesAdded: 1,
    });
    expect(loadScanDirectories(root)).toEqual(['kept', deep]);
    expect(inspect((graph) => graph.searchNodes('outsideSelection'))).toEqual([]);
    await expect(register(path.join(root, deep), { onProgress: () => { throw new Error('No-op'); } }))
      .resolves.toMatchObject({ initialized: false, added: false, filesAdded: 0 });
  });

  it.each(['filesystem', 'git'])('enrolls a deep subtree and leaves a disjoint edited source for ordinary sync (%s)', async (mode) => {
    if (mode === 'git') execFileSync('git', ['init', '--quiet', root]);
    config('directories:\n  - kept\n');
    write(kept, `import { newTarget } from '../${deep}/target';\nexport function oldCaller() { return newTarget(); }\n`);
    await index();
    expect(inspect(callersOfTarget)).toEqual([]);
    write(kept, `import { newTarget } from '../${deep}/target';\nexport function editedSentinel() { return newTarget(); }\n`);
    write(target, 'export function newTarget() { return 1; }\n');
    const scanned: string[] = [];

    await expect(register(path.join(root, deep), { onProgress: (p) => {
      if (p.phase === 'scanning' && p.currentFile) scanned.push(p.currentFile);
    } })).resolves.toMatchObject({
      workspaceRoot: root, directory: deep, initialized: false, added: true, filesAdded: 1, filesModified: 0,
    });

    expect(scanned).toEqual([target]);
    expect(loadScanDirectories(root)).toEqual(['kept', deep]);
    expect(CodeGraph.isInitialized(path.join(root, deep))).toBe(false);
    expect(inspect(callersOfTarget)).toContain('oldCaller');
    expect(inspect((graph) => graph.searchNodes('editedSentinel'))).toEqual([]);

    const graph = await CodeGraph.open(root);
    try {
      expect(await graph.sync()).toMatchObject({ filesAdded: 0, filesModified: 1 });
      expect(callersOfTarget(graph)).toContain('editedSentinel');
    } finally { graph.close(); }
  });

  it('does not scan on repeat, on the existing root, or below an enrolled ancestor', async () => {
    config('directories: []\n');
    await index();
    write(`${deep}/nested/hidden-before-sync.ts`, 'export function original() {}\n');
    await register(path.join(root, deep));
    write(`${deep}/nested/hidden-before-sync.ts`, 'export function editAfterRegistration() {}\n');
    const onProgress = () => { throw new Error('No-op must not index'); };

    for (const directory of [deep, '.', `${deep}/nested`]) {
      await expect(register(path.join(root, directory), { onProgress })).resolves.toMatchObject({
        directory, initialized: false, added: false, filesAdded: 0, filesModified: 0,
      });
    }
    expect(inspect((graph) => graph.searchNodes('editAfterRegistration'))).toEqual([]);
  });

  it('links an existing Go interface to a newly enrolled implementation before publishing', async () => {
    config('directories: [kept]\n');
    write('kept/api.go', 'package api\ntype Runner interface { Run() }\n');
    write(`${deep}/type.go`, 'package worker\ntype Worker struct {}\n');
    write(`${deep}/method.go`, 'package worker\nfunc (w Worker) Run() {}\n');
    await index();

    const implementations = () => inspect((graph) => graph.searchNodes('Run')
      .filter(({ node }) => node.filePath === 'kept/api.go' && node.name === 'Run')
      .flatMap(({ node }) => graph.getCallees(node.id))
      .filter(({ edge }) => edge.metadata?.synthesizedBy === 'interface-impl'));
    expect(implementations()).toEqual([]);

    const stages: string[] = [];
    const publication: IndexProgress[] = [];
    await register(path.join(root, deep), { onProgress: (progress) => {
      if (progress.phase === 'linking' && progress.detail) stages.push(progress.detail);
      if (progress.phase === 'publishing-links') publication.push(progress);
    } });

    const linked = implementations();
    expect(linked).toHaveLength(1);
    expect(linked[0]).toMatchObject({ node: { filePath: `${deep}/method.go` }, edge: { provenance: 'heuristic' } });
    expect([...new Set(stages)]).toEqual([
      'Linking cross-file Go methods',
      'Matching Go interface implementations',
      'Linking interface dispatch',
    ]);
    expect(publication[0]).toEqual({ phase: 'publishing-links', current: 0, total: 0 });
    expect(publication.some(({ total }) => total > 0)).toBe(true);
    expect(publication.some(({ current, total }) => total > 0 && current === total)).toBe(true);
    expect(publication.find(({ detail }) => detail === 'Committing changes')).toMatchObject({ current: 0, total: 0, completed: false });
    expect(publication.at(-1)).toMatchObject({ detail: 'Complete', completed: true });

    const rebuilt = await CodeGraph.recreate(root);
    try { expect((await rebuilt.indexAll()).success).toBe(true); }
    finally { rebuilt.close(); }
    expect(implementations().map(({ edge }) => edge)).toEqual(linked.map(({ edge }) => edge));
  });

  it('expands an ancestor without revisiting the already covered subtree', async () => {
    config(`directories:\n  - ${deep}/old\n`);
    const existing = `${deep}/old/old.ts`;
    write(existing, 'export function original() {}\n');
    await index();
    write(existing, 'export function editedSentinel() {}\n');
    write(target, 'export function newTarget() {}\n');

    await expect(register(path.join(root, deep))).resolves.toMatchObject({ added: true, filesAdded: 1, filesModified: 0 });
    expect(loadScanDirectories(root)).toEqual([deep]);
    expect(inspect((graph) => graph.searchNodes('editedSentinel'))).toEqual([]);
  });

  it.each(['edited', 'interrupted'])('scans earlier configured child coverage without a trusted fingerprint (%s)', async (prior) => {
    config('directories: []\n');
    await index();
    const child = `${deep}/child`;
    write(`${child}/child.ts`, 'export function childNotYetIndexed() {}\n');
    write(target, 'export function newTarget() {}\n');
    if (prior === 'edited') {
      config(`directories: ['${child}']\n`);
    } else {
      await expect(register(path.join(root, child), { onProgress: () => { throw new Error('Stopped before discovery'); } }))
        .rejects.toThrow(/Stopped before discovery/);
    }
    expect(loadScanDirectories(root)).toEqual([child]);

    await expect(register(path.join(root, deep))).resolves.toMatchObject({ added: true, filesAdded: 2 });

    expect(loadScanDirectories(root)).toEqual([deep]);
    expect(inspect((graph) => graph.searchNodes('childNotYetIndexed'))).not.toEqual([]);
  });

  it('does not open an unrelated indexed source for framework discovery', async () => {
    config('directories: [kept]\n');
    const unrelated = write('kept/Unrelated.java', 'public class Unrelated {}\n');
    await index();
    write(target, 'export function newTarget() {}\n');
    const opens = vi.mocked(fs.openSync);
    opens.mockClear();

    await register(path.join(root, deep));

    expect(opens.mock.calls.map(([file]) => file)).not.toContain(unrelated);
  });

  it.each(['filesystem', 'git'])('retains include, ignore, and explicit exclude precedence (%s)', async (mode) => {
    if (mode === 'git') execFileSync('git', ['init', '--quiet', root]);
    config(`directories: []\ninclude: ['${deep}/opted/**']\nexclude: ['${deep}/opted/overruled.ts']\n`);
    write('packages/.gitignore', 'group/new-app/opted/\ngroup/new-app/ignored/\n');
    write(`${deep}/opted/allowed.ts`, 'export function allowedOptIn() {}\n');
    write(`${deep}/opted/overruled.ts`, 'export function excludedOptIn() {}\n');
    write(`${deep}/ignored/ignored.ts`, 'export function simplyIgnored() {}\n');
    await index();

    await expect(register(path.join(root, deep))).resolves.toMatchObject({ added: true, filesAdded: 1 });
    expect(inspect((graph) => graph.searchNodes('allowedOptIn'))).not.toEqual([]);
    expect(inspect((graph) => graph.searchNodes('excludedOptIn'))).toEqual([]);
    expect(inspect((graph) => graph.searchNodes('simplyIgnored'))).toEqual([]);
  });

  it('retries an enrolled subtree when linking was interrupted after storing its source', async () => {
    config('directories: []\n');
    await index();
    write(target, 'export function newTarget() {}\nexport function caller() { return newTarget(); }\n');

    await expect(register(path.join(root, deep), { onProgress: (p) => {
      if (p.phase === 'resolving') throw new Error('Interrupted linking');
    } })).rejects.toThrow(/enroll|register/i);
    expect(loadScanDirectories(root)).toEqual([deep]);

    await expect(register(path.join(root, deep))).resolves.toMatchObject({ added: false, initialized: false });
    expect(inspect(callersOfTarget)).toContain('caller');
    await expect(register(path.join(root, deep), { onProgress: () => { throw new Error('No-op'); } }))
      .resolves.toMatchObject({ added: false, filesAdded: 0, filesModified: 0 });
  });

  it('does not certify unrelated scope drift and leaves it for ordinary reconciliation', async () => {
    config('directories: [kept]\n');
    write(kept, 'export function oldCaller() {}\n');
    await index();
    config(`directories: [kept]\nexclude: ['${kept}']\n`);
    write(target, 'export function newTarget() {}\n');

    await expect(register(path.join(root, deep))).resolves.toMatchObject({ filesAdded: 1, filesModified: 0 });
    expect(inspect((graph) => graph.searchNodes('oldCaller'))).not.toEqual([]);

    const graph = await CodeGraph.open(root);
    try { expect((await graph.sync({ paths: [target] })).removedFilePaths).toEqual([kept]); }
    finally { graph.close(); }
  });

  it('keeps a new subtree retryable if Git reports an incomplete listing with exit code zero', async () => {
    execFileSync('git', ['init', '--quiet', root]);
    config('directories: []\n');
    await index();
    write(target, 'export function newTarget() {}\n');
    const warning = 'warning: could not open a directory';
    vi.mocked(spawnSync).mockReturnValueOnce({
      pid: 0, status: 0, signal: null, output: [null, '', warning], stdout: '', stderr: warning,
    });

    await expect(register(path.join(root, deep))).rejects.toThrow(warning);
    expect(loadScanDirectories(root)).toEqual([deep]);
    expect(inspect((graph) => graph.searchNodes('newTarget'))).toEqual([]);
    await expect(register(path.join(root, deep))).resolves.toMatchObject({ added: false, filesAdded: 1 });
  });

  it('rejects missing paths, regular files, and missing initialization when not allowed', async () => {
    const file = write('ordinary.txt', 'not a directory');
    await expect(register(path.join(root, 'missing'))).rejects.toThrow(/directory/i);
    await expect(register(file)).rejects.toThrow(/directory/i);
    await expect(register(root, { allowInitialize: false })).rejects.toThrow(/init/i);
    expect(CodeGraph.isInitialized(root)).toBe(false);
  });

  it('does not write the registry while another writer holds the workspace lock', async () => {
    config('directories: []\n');
    await index();
    write(target, 'export function newTarget() {}\n');
    const lock = new FileLock(path.join(root, '.codegraph', 'codegraph.lock'));
    lock.acquire();
    try {
      await expect(register(path.join(root, deep))).rejects.toThrow(/lock/i);
      expect(loadScanDirectories(root)).toEqual([]);
    } finally { lock.release(); }
  });

  it.each(['fresh root', 'config-only parent', 'existing parent'])('opens the bound database through a stable storage link (%s)', async (mode) => {
    const data = path.join(temp, 'workspace-data');
    fs.mkdirSync(data);
    fs.symlinkSync(data, path.join(root, '.codegraph'), 'junction');
    const existing = mode === 'existing parent';
    const selected = mode === 'fresh root' ? 'src' : deep;
    config(mode === 'fresh root' ? 'directories: [src]\n' : 'directories: []\n');
    if (existing) await index();
    write(`${selected}/sample.ts`, 'export function sample() {}\n');
    const databasePath = path.join(fs.realpathSync.native(data), 'codegraph.db');
    const initialize = vi.spyOn(DatabaseConnection, 'initialize');
    const open = vi.spyOn(DatabaseConnection, 'open');
    const replaced = existing ? vi.spyOn(DatabaseConnection.prototype, 'isReplacedOnDisk').mockReturnValueOnce(true) : undefined;
    try {
      await expect(register(mode === 'fresh root' ? root : path.join(root, selected)))
        .resolves.toMatchObject({ workspaceRoot: root, filesAdded: 1 });
      expect.soft(initialize.mock.calls.map(([file]) => file)).toEqual(existing ? [] : [databasePath]);
      // The existing graph opens once initially and once to heal a reported replacement.
      expect(open.mock.calls.map(([file]) => file)).toEqual(existing ? [databasePath, databasePath] : []);
    } finally {
      replaced?.mockRestore();
      open.mockRestore();
      initialize.mockRestore();
    }
  });

  it.runIf(process.platform !== 'win32')('refuses a symlinked database leaf before opening a registration writer', async () => {
    const data = path.join(temp, 'workspace-data');
    const outside = path.join(temp, 'other.db');
    fs.mkdirSync(data);
    fs.symlinkSync(data, path.join(root, '.codegraph'), 'dir');
    fs.writeFileSync(outside, '');
    fs.symlinkSync(outside, path.join(data, 'codegraph.db'), 'file');
    config('directories: []\n');

    const initialize = vi.spyOn(DatabaseConnection, 'initialize').mockImplementation(() => {
      throw new Error('Unexpected database initialization');
    });
    const open = vi.spyOn(DatabaseConnection, 'open');
    try {
      await expect.soft(register(root)).rejects.toThrow(/regular database file/);
      expect.soft(initialize).not.toHaveBeenCalled();
      expect.soft(open).not.toHaveBeenCalled();
      expect(fs.readFileSync(outside, 'utf8')).toBe('');
    } finally {
      open.mockRestore();
      initialize.mockRestore();
    }
  });

  it.runIf(process.platform !== 'win32')('refuses to edit either config when workspace storage changes before sync acquires the mutex', async () => {
    const marker = path.join(root, '.codegraph');
    const originalData = path.join(temp, 'original-data');
    fs.mkdirSync(originalData);
    fs.symlinkSync(originalData, marker, 'dir');
    const originalConfig = 'directories: []\n';
    config(originalConfig);
    CodeGraph.initSync(root).close();
    write(target, 'export function newTarget() {}\n');

    const otherRoot = path.join(temp, 'other');
    const otherData = path.join(otherRoot, '.codegraph');
    const otherConfig = 'directories: [] # other workspace\n';
    fs.mkdirSync(otherRoot);
    const other = CodeGraph.initSync(otherRoot);
    try { expect((await other.indexAll()).success).toBe(true); }
    finally { other.close(); }
    fs.writeFileSync(path.join(otherData, 'config.yaml'), otherConfig);

    const acquire = Mutex.prototype.acquire;
    const duringWait = vi.spyOn(Mutex.prototype, 'acquire').mockImplementationOnce(async function (this: Mutex) {
      const release = await acquire.call(this);
      fs.unlinkSync(marker);
      fs.symlinkSync(otherData, marker, 'dir');
      return release;
    });
    try {
      await expect.soft(register(path.join(root, deep))).rejects.toThrow(/workspace changed during registration/);
      expect.soft(fs.readFileSync(path.join(originalData, 'config.yaml'), 'utf8')).toBe(originalConfig);
      expect.soft(fs.readFileSync(path.join(otherData, 'config.yaml'), 'utf8')).toBe(otherConfig);
      expect(fs.existsSync(path.join(originalData, 'codegraph.lock'))).toBe(false);
    } finally {
      duringWait.mockRestore();
    }
  });

  it('does not replace the existing database when the SDK rebuild encounters an active writer', async () => {
    write(kept, 'export function preservedAcrossRebuildRefusal() {}\n');
    config('directories: [kept]\n');
    await index();
    const lock = new FileLock(path.join(root, '.codegraph', 'codegraph.lock'));
    lock.acquire();
    try {
      const refusal = await CodeGraph.recreate(root).then((fresh) => { fresh.destroy(); return null; }, (error: unknown) => error);

      expect(inspect((graph) => graph.searchNodes('preservedAcrossRebuildRefusal'))).not.toEqual([]);
      expect(refusal).toBeInstanceOf(LockUnavailableError);
    } finally { lock.release(); }
  });

  it('holds the rebuild lock throughout the scoped callback and does not let its index function escape the lock', async () => {
    config('directories: [kept]\n');
    write(kept, 'export function rebuiltSource() {}\n');
    await index();
    write(target, 'export function newlyEnrolled() {}\n');

    const outsideCallback = await CodeGraph.withRecreatedIndex(root, async (fresh, rebuild) => {
      expect(fresh.searchNodes('rebuiltSource')).toEqual([]);
      await expect(register(path.join(root, deep))).rejects.toBeInstanceOf(LockUnavailableError);
      expect(await rebuild()).toMatchObject({ success: true, filesIndexed: 1 });
      await expect(register(path.join(root, deep))).rejects.toBeInstanceOf(LockUnavailableError);
      return rebuild;
    });

    await expect(outsideCallback()).rejects.toThrow(/lock|scope/i);
    await expect(register(path.join(root, deep))).resolves.toMatchObject({ added: true, filesAdded: 1 });
  });

  it.runIf(process.platform !== 'win32')('rejects a descendant symlink pointing outside its workspace', async () => {
    config('directories: []\n');
    await index();
    const outside = path.join(temp, 'sibling');
    fs.mkdirSync(outside);
    const alias = path.join(root, 'alias');
    fs.symlinkSync(outside, alias, 'dir');

    await expect(register(alias)).rejects.toThrow(/outside|contain/i);
    expect(loadScanDirectories(root)).toEqual([]);
    expect(CodeGraph.isInitialized(outside)).toBe(false);
  });

  it.runIf(process.platform !== 'win32')('does not inspect a symlink excluded by workspace policy', async () => {
    const link = `${deep}/ignored-symlink`;
    config(`directories: []\nexclude: ['${link}']\n`);
    await index();
    write(target, 'export function newTarget() {}\n');
    const outside = path.join(temp, 'sibling');
    fs.mkdirSync(outside);
    fs.symlinkSync(outside, path.join(root, link), 'dir');

    await expect(register(path.join(root, deep))).resolves.toMatchObject({ added: true, filesAdded: 1 });
  });
});
