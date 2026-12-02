import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import CodeGraph, { getDatabasePath } from '../src';
import { getCodeGraphDir, isInitialized } from '../src/directory';
import { getWorkspaceConfigPath, loadWorkspaceConfig } from '../src/workspace-config';
import { WASM_RUNTIME_FLAGS } from '../src/extraction/wasm-runtime-flags';
import { FileLock } from '../src/utils';

const bin = resolve(__dirname, '../dist/bin/codegraph.js');

describe('CLI workspace registration', () => {
  let root: string;

  beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'cg-cli-workspace-')); });
  afterEach(() => { rmSync(root, { recursive: true, force: true }); });

  function run(cwd: string, ...args: string[]) {
    const result = spawnSync(process.execPath, [...WASM_RUNTIME_FLAGS, bin, ...args], {
      cwd,
      encoding: 'utf8',
      timeout: 25_000,
      env: {
        ...process.env, HOME: dirname(root), USERPROFILE: dirname(root), CODEGRAPH_TELEMETRY: '0',
        CODEGRAPH_NO_DAEMON: '1', CODEGRAPH_NO_WATCH: '1', CODEGRAPH_NO_UPDATE_CHECK: '1', NO_COLOR: '1',
      },
    });
    if (result.error) throw result.error;
    return { status: result.status, output: result.stdout + result.stderr, stdout: result.stdout };
  }

  function succeeds(cwd: string, ...args: string[]): void {
    const result = run(cwd, ...args);
    expect(result.status, result.output).toBe(0);
  }

  function write(file: string, content: string): void {
    const absolute = join(root, file);
    mkdirSync(dirname(absolute), { recursive: true });
    writeFileSync(absolute, content);
  }

  function inspect<T>(read: (graph: CodeGraph) => T): T {
    const graph = CodeGraph.openSync(root, { readOnly: true });
    try { return read(graph); } finally { graph.destroy(); }
  }

  it('initializes with repeated scan roots, not every sibling', () => {
    write('a/main.ts', 'export function first() {}');
    write('b/main.ts', 'export function second() {}');
    write('c/main.ts', 'export function ignored() {}');

    succeeds(root, 'init', '--yes', '--scan-directory', 'a', '--scan-directory', 'b');

    expect(loadWorkspaceConfig(root)?.directories).toEqual(['a', 'b']);
    expect(inspect(graph => graph.getFiles().map(file => file.path))).toEqual(['a/main.ts', 'b/main.ts']);
  });

  it('enrolls deeply nested cwd via index without rebuilding unrelated files', () => {
    const first = 'one/team/service/web';
    const second = 'two/team/service/api';
    write(`${first}/main.ts`, 'export function initial() {}');
    write(`${second}/main.ts`, 'export function enrolled() {}');

    succeeds(root, 'init', '--yes', '--empty');
    expect(loadWorkspaceConfig(root)?.directories).toEqual([]);
    expect(inspect(graph => graph.getFiles())).toEqual([]);

    const enrolled = run(join(root, first), 'index');
    expect(enrolled.status, enrolled.output).toBe(0);
    expect(enrolled.stdout).toMatch(/Scanning files\.\.\.[\s\S]*Parsing code\.\.\.[\s\S]*Registered/);
    const earlier = inspect(graph => graph.getFile(`${first}/main.ts`));
    expect(earlier).not.toBeNull();
    write(`${first}/main.ts`, 'export function notRescannedYet() {}');
    const quiet = run(join(root, second), 'index', '--quiet', '-v');
    expect(quiet.status, quiet.output).toBe(0);
    expect(quiet.stdout).toBe('');
    const repeated = run(join(root, second), 'index');
    expect(repeated.status, repeated.output).toBe(0);
    expect(repeated.stdout).toContain('Already registered');
    expect(repeated.stdout).not.toContain('Scanning files');

    expect(loadWorkspaceConfig(root)?.directories).toEqual([first, second]);
    expect(inspect(graph => graph.getFile(`${first}/main.ts`))).toEqual(earlier);
    expect(inspect(graph => graph.getFile(`${second}/main.ts`))?.nodeCount).toBeGreaterThan(0);
    expect(isInitialized(join(root, first))).toBe(false);
    expect(isInitialized(join(root, second))).toBe(false);

    succeeds(root, 'index', '--quiet');
    expect(inspect(graph => graph.searchNodes('notRescannedYet'))).toHaveLength(1);
  });

  it.each([
    { mode: 'plain', args: [] },
    { mode: 'verbose', args: ['--verbose'] },
  ])('reports publication rows and commit state through the $mode CLI', ({ mode, args }) => {
    write('api/runner.go', 'package api\ntype Runner interface { Run() }\n');
    write('worker/runner.go', 'package worker\ntype Worker struct {}\nfunc (w Worker) Run() {}\n');
    succeeds(root, 'init', '--yes', '--scan-directory', 'api');

    const result = run(join(root, 'worker'), 'index', ...args);

    expect(result.status, result.output).toBe(0);
    if (mode === 'plain') {
      expect(result.stdout).toMatch(/Publishing synthesized edges: Applying links [\d,]+\/[\d,]+ rows \(100%\)/);
    } else {
      expect(result.stdout).toContain('Phase: publishing-links');
      expect(result.stdout).toMatch(/Applying links[^\n]*\n(?:[^\n]*\n)*?\[\d+\.\d+s\]\s+\d+\/\d+ \(100%\)/);
    }
    const committing = result.stdout.split(/\r?\n/).find((line) => line.includes('Committing changes'));
    expect(committing).toBeDefined();
    expect(committing).not.toContain('%');
    expect(result.stdout).toMatch(/Committing changes[\s\S]*Complete[\s\S]*Registered/);
    expect(inspect((graph) => graph.searchNodes('Run')
      .filter(({ node }) => node.filePath === 'api/runner.go')
      .flatMap(({ node }) => graph.getCallees(node.id))
      .some(({ edge }) => edge.metadata?.synthesizedBy === 'interface-impl'))).toBe(true);
  });

  it('rejects conflicting initial scan flags before creating a database', () => {
    const result = run(root, 'init', '--yes', '--empty', '--scan-directory', 'src');
    expect(result.status).toBe(1);
    expect(result.output).toContain('Cannot combine --empty with --scan-directory.');
    expect(isInitialized(root)).toBe(false);
  });

  it.each([{ args: [] }, { args: ['.'] }])('refuses nested init without --force (path args: $args)', ({ args }) => {
    write('child/inner/source.ts', 'export function childEntry() {}');
    const child = join(root, 'child', 'inner');
    succeeds(root, 'init', '--yes', '--empty');
    const parentConfig = readFileSync(getWorkspaceConfigPath(root), 'utf8');

    const refused = run(child, 'init', '--yes', ...args);

    expect(refused.status, refused.output).toBe(1);
    expect(refused.output).toContain('--force');
    expect(readFileSync(getWorkspaceConfigPath(root), 'utf8')).toBe(parentConfig);
    expect(inspect(graph => graph.getFiles())).toEqual([]);
    expect(existsSync(getCodeGraphDir(child))).toBe(false);
  });

  it('creates and indexes a separate local workspace with nested init --force', () => {
    write('child/inner/source.ts', 'export function childEntry() {}');
    const child = join(root, 'child', 'inner');
    succeeds(root, 'init', '--yes', '--empty');
    const parentConfig = readFileSync(getWorkspaceConfigPath(root), 'utf8');

    succeeds(child, 'init', '--force', '--yes');

    expect(readFileSync(getWorkspaceConfigPath(root), 'utf8')).toBe(parentConfig);
    expect(inspect(graph => graph.getFiles())).toEqual([]);
    expect(isInitialized(child)).toBe(true);
    const local = CodeGraph.openSync(child, { readOnly: true });
    try { expect(local.searchNodes('childEntry')).toHaveLength(1); }
    finally { local.destroy(); }
  });

  it('edits the parent configuration from a descendant without implicitly indexing', () => {
    write('app/deep/entry.ts', 'export function selected() {}');
    write('other/entry.ts', 'export function excluded() {}');
    succeeds(root, 'init', '--yes', '--empty');
    const nested = join(root, 'app', 'deep');

    succeeds(nested, 'config', 'add', 'directories', 'app');
    succeeds(nested, 'config', 'add', 'exclude', '**/generated/**');
    succeeds(nested, 'config', 'set', 'background.intervalSeconds', '120');
    const listed = run(nested, 'config', 'list', '--json');
    expect(listed.status, listed.output).toBe(0);
    expect(listed.output).toContain('**/generated/**');
    expect(loadWorkspaceConfig(root)).toMatchObject({
      directories: ['app'], exclude: ['**/generated/**'], background: { intervalSeconds: 120 },
    });
    expect(inspect(graph => graph.getFiles())).toEqual([]);

    succeeds(nested, 'config', 'remove', 'directories', 'app');
    expect(loadWorkspaceConfig(root)?.directories).toEqual([]);
  });

  it('preserves the current index when a root rebuild contends with registration', () => {
    write('original.ts', 'export function keepWhileLocked() {}');
    succeeds(root, 'init', '--yes');
    const lock = new FileLock(join(dirname(getDatabasePath(root)), 'codegraph.lock'));

    lock.withLock(() => {
      const refused = run(root, 'index', '--quiet');
      expect(refused.status, refused.output).toBe(1);
      expect(inspect(graph => graph.searchNodes('keepWhileLocked'))).toHaveLength(1);
    });

    succeeds(root, 'index', '--quiet');
    expect(inspect(graph => graph.searchNodes('keepWhileLocked'))).toHaveLength(1);
  });
});
