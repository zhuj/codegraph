import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { DatabaseConnection } from '../src/db';
import { QueryBuilder } from '../src/db/queries';
import { ExtractionOrchestrator } from '../src/extraction';

vi.mock('fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('fs')>();
  return { ...fs, existsSync: vi.fn(fs.existsSync), openSync: vi.fn(fs.openSync), readdirSync: vi.fn(fs.readdirSync), statSync: vi.fn(fs.statSync) };
});
vi.mock('fs/promises', async (importOriginal) => {
  const fsp = await importOriginal<typeof import('fs/promises')>();
  return { ...fsp, open: vi.fn(fsp.open), stat: vi.fn(fsp.stat) };
});
vi.mock('child_process', async (importOriginal) => {
  const cp = await importOriginal<typeof import('child_process')>();
  return { ...cp, execFileSync: vi.fn(cp.execFileSync), spawnSync: vi.fn(cp.spawnSync) };
});

describe('subtree extraction sync', () => {
  let temp: string;
  let root: string;
  let connection: DatabaseConnection;
  let queries: QueryBuilder;
  let extraction: ExtractionOrchestrator;
  const local = { directory: 'packages/app', knownFrameworks: [] };
  const selected = 'packages/app/kept.ts';
  const sibling = 'packages/app-other/sentinel.ts';

  function write(relativePath: string, contents: string) {
    const absolute = path.join(root, relativePath);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, contents);
  }

  beforeEach(() => {
    temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-local-extraction-'));
    root = path.join(temp, 'checkout');
    fs.mkdirSync(root);
    connection = DatabaseConnection.initialize(path.join(temp, 'graph.db'));
    queries = new QueryBuilder(connection.getDb());
    extraction = new ExtractionOrchestrator(root, queries);
  });

  afterEach(() => {
    vi.resetAllMocks();
    connection.close();
    fs.rmSync(temp, { recursive: true, force: true });
  });

  it.each(['git', 'walk'])('reconciles only subtree paths and applies ignore rules via %s', async (mode) => {
    if (mode === 'git') execFileSync('git', ['init', '--quiet', root]);
    const removed = 'packages/app/gone.ts';
    const added = 'packages/app/added.ts';
    const ignored = 'packages/app/hidden/nope.ts';
    write('packages/.gitignore', 'app/hidden/\n');
    write(selected, 'export function wasKept() {}');
    write(removed, 'export function wasRemoved() {}');
    write(sibling, 'export function outOfScope() {}');
    if (mode === 'git') execFileSync('git', ['add', '--', selected, removed, sibling], { cwd: root });
    await extraction.indexAll();
    const before = queries.getFileByPath(sibling);
    queries.setMetadata('indexed_scope_config', 'prior-global-stamp');
    write('codegraph.json', JSON.stringify({ includeIgnored: ['**/external/'], exclude: ['**/skipped/'] }));
    write(selected, 'export function nowChangedInThisSubtree() {}');
    fs.unlinkSync(path.join(root, removed));
    write(added, 'export function newlyAdded() {}');
    write(ignored, 'export function neverIndexed() {}');
    write('packages/app/skipped/nope.ts', 'export function explicitlyExcluded() {}');
    write(sibling, 'export function sentinelShouldNotBeReadOrStored() {}');
    const callback = vi.fn((filePath: string) => queries.getFileByPath(filePath)?.contentHash);
    vi.clearAllMocks();

    const result = await extraction.sync(undefined, undefined, undefined, callback, { local });

    expect(result).toMatchObject({ filesAdded: 1, filesModified: 1, filesRemoved: 1, removedFilePaths: [removed] });
    expect(new Set(result.changedFilePaths)).toEqual(new Set([selected, added]));
    expect(callback.mock.calls.map(([file]) => file).sort()).toEqual([added, removed, selected].sort());
    expect(callback.mock.results[callback.mock.calls.findIndex(([file]) => file === removed)]?.value).toBeDefined();
    expect(queries.getFileByPath(removed)).toBeNull();
    expect(queries.getFileByPath(ignored)).toBeNull();
    expect(queries.getFileByPath(sibling)).toEqual(before);
    expect(queries.getMetadata('indexed_scope_config')).toBe('prior-global-stamp');
    const outside = path.join(root, 'packages', 'app-other');
    const fsCalls = [
      ...vi.mocked(fs.openSync).mock.calls, ...vi.mocked(fsp.open).mock.calls,
      ...vi.mocked(fs.statSync).mock.calls, ...vi.mocked(fsp.stat).mock.calls,
      ...vi.mocked(fs.readdirSync).mock.calls,
    ];
    expect(fsCalls.filter(([target]) => target === outside || target === path.join(root, sibling))).toEqual([]);
    if (mode === 'git') {
      const gitListings = [...vi.mocked(execFileSync).mock.calls, ...vi.mocked(spawnSync).mock.calls]
        .flatMap(([cmd, args]) => cmd === 'git' && Array.isArray(args) && args.includes('ls-files') ? [args] : []);
      expect(gitListings.length).toBeGreaterThan(0);
      for (const listing of gitListings) expect(listing.join(' ')).toContain('packages/app/');
    }
  });

  it('reconciles prior inventory when the selected directory has been removed', async () => {
    execFileSync('git', ['init', '--quiet', root]);
    write(selected, 'export function oldLocal() {}');
    write(sibling, 'export function untouched() {}');
    execFileSync('git', ['add', '--', selected, sibling], { cwd: root });
    await extraction.indexAll();
    fs.rmSync(path.join(root, local.directory), { recursive: true });
    fs.unlinkSync(path.join(root, sibling));

    const result = await extraction.sync(undefined, undefined, undefined, undefined, { local });

    expect(result.removedFilePaths).toEqual([selected]);
    expect(queries.getFileByPath(sibling)).not.toBeNull();
  });

  it('preserves tracked files when the selected directory cannot be observed', async () => {
    write(selected, 'export function beforeDeniedDiscovery() {}');
    await extraction.indexAll();
    const before = queries.getFileByPath(selected);
    const blocked = path.join(root, local.directory);
    const { readdirSync } = await vi.importActual<typeof fs>('fs');
    vi.mocked(fs.readdirSync).mockImplementation(((...args: Parameters<typeof readdirSync>) => {
      if (args[0] === blocked) throw Object.assign(new Error('denied'), { code: 'EACCES' });
      return readdirSync(...args);
    }) as typeof readdirSync);

    const result = await extraction.sync(undefined, undefined, undefined, undefined, { local });

    expect(result.failedDiscoveryPaths).toEqual([local.directory]);
    expect(result.filesRemoved).toBe(0);
    expect(queries.getFileByPath(selected)).toEqual(before);
  });

  it.runIf(process.platform !== 'win32').each(['git', 'walk'])('ignores an out-of-scope file symlink via %s', async (mode) => {
    if (mode === 'git') execFileSync('git', ['init', '--quiet', root]);
    write(selected, 'export function oldLocal() {}');
    write(sibling, 'export function unrelatedTarget() {}');
    if (mode === 'git') execFileSync('git', ['add', '--', selected], { cwd: root });
    await extraction.indexAll();
    const before = queries.getFileByPath(selected);
    fs.unlinkSync(path.join(root, selected));
    fs.symlinkSync(path.join('..', 'app-other', 'sentinel.ts'), path.join(root, selected));
    const added = 'packages/app/new.ts';
    write(added, 'export function newLocal() {}');
    vi.clearAllMocks();

    const result = await extraction.sync(undefined, undefined, undefined, undefined, { local });

    expect(result.failedDiscoveryPaths).toBeUndefined();
    expect(result.failedFilePaths).toBeUndefined();
    expect(result.addedFilePaths).toEqual([added]);
    expect(result.filesRemoved).toBe(0);
    expect(queries.getFileByPath(selected)).toEqual(before);
    expect([...vi.mocked(fs.openSync).mock.calls, ...vi.mocked(fsp.stat).mock.calls]
      .some(([target]) => target === path.join(root, sibling))).toBe(false);
  });

  it.runIf(process.platform !== 'win32').each(['git', 'walk'])('preserves indexed descendants of an ignored directory symlink via %s', async (mode) => {
    if (mode === 'git') execFileSync('git', ['init', '--quiet', root]);
    const aliasedDirectory = 'packages/app/alias';
    const indexedChild = `${aliasedDirectory}/old.ts`;
    write(indexedChild, 'export function priorChild() {}');
    write(sibling, 'export function unrelatedTarget() {}');
    if (mode === 'git') execFileSync('git', ['add', '--', indexedChild], { cwd: root });
    await extraction.indexAll();
    const before = queries.getFileByPath(indexedChild);
    expect(before).not.toBeNull();
    fs.rmSync(path.join(root, aliasedDirectory), { recursive: true });
    fs.symlinkSync(path.join('..', 'app-other'), path.join(root, aliasedDirectory), 'dir');
    vi.clearAllMocks();

    const result = await extraction.sync(undefined, undefined, undefined, undefined, { local });

    expect(result.failedDiscoveryPaths).toBeUndefined();
    expect(result.failedFilePaths).toBeUndefined();
    expect(result.filesRemoved).toBe(0);
    expect(queries.getFileByPath(indexedChild)).toEqual(before);
    expect(queries.getFileByPath(`${aliasedDirectory}/sentinel.ts`)).toBeNull();
    expect(vi.mocked(fs.readdirSync).mock.calls.some(([target]) =>
      target === path.join(root, aliasedDirectory) || target === path.dirname(path.join(root, sibling)))).toBe(false);
  });

  it('finds an opted-in embedded repository below a collapsed ignored parent', async () => {
    execFileSync('git', ['init', '--quiet', root]);
    await extraction.indexAll();
    write('.gitignore', '/packages/\n');
    write('codegraph.json', JSON.stringify({ includeIgnored: ['packages/app/external/'] }));
    const child = 'packages/app/external/fixture.ts';
    write(child, 'export function inOptedInRepository() {}');
    execFileSync('git', ['init', '--quiet', path.dirname(path.join(root, child))]);
    write(sibling, 'export function ignoredSibling() {}');

    const result = await extraction.sync(undefined, undefined, undefined, undefined, { local });

    expect(result.addedFilePaths).toEqual([child]);
    expect(queries.getFileByPath(sibling)).toBeNull();
  });

  it('replays unchanged bytes under ordinary framework detection without losing incoming edges', async () => {
    write(sibling, 'export function caller() {}');
    await extraction.indexAll();
    write('package.json', JSON.stringify({ dependencies: { express: '*' } }));
    write(selected, [
      "import express from 'express';",
      'const app = express();',
      'export function handler() {}',
      "app.get('/replayed', handler);",
    ].join('\n'));
    await extraction.sync(undefined, undefined, undefined, undefined, { local });
    const before = queries.getFileByPath(selected);
    expect(before).not.toBeNull();
    const caller = queries.getNodesByFile(sibling).find((node) => node.name === 'caller');
    const handler = queries.getNodesByFile(selected).find((node) => node.name === 'handler');
    if (!caller || !handler) throw new Error('Missing replay fixture nodes');
    expect(queries.getNodesByFile(selected).filter((node) => node.kind === 'route')).toEqual([]);
    queries.insertEdge({ source: caller.id, target: handler.id, kind: 'calls' });

    const result = await extraction.sync(undefined, undefined, undefined, undefined, { replayPaths: new Set([selected]) });

    expect(result.changedFilePaths).toContain(selected);
    expect(queries.getFileByPath(selected)?.contentHash).toBe(before?.contentHash);
    expect(queries.getNodesByFile(selected)).toContainEqual(expect.objectContaining({ kind: 'route', name: 'GET /replayed' }));
    expect(queries.getOutgoingEdges(caller.id)).toContainEqual(expect.objectContaining({ kind: 'calls', target: handler.id }));
  });

  it('classifies Shopify templates from indexed theme markers without probing outside', async () => {
    const marker = 'layout/theme.liquid';
    const template = 'templates/home.json';
    write(marker, '<main>{{ content_for_layout }}</main>');
    await extraction.indexAll();
    expect(queries.getFileByPath(marker)?.language).toBe('liquid');
    fs.unlinkSync(path.join(root, marker));
    write(template, JSON.stringify({ sections: {} }));
    vi.clearAllMocks();

    const result = await extraction.sync(undefined, undefined, undefined, undefined, {
      local: { directory: 'templates', knownFrameworks: [] },
    });

    expect(result.addedFilePaths).toEqual([template]);
    expect(queries.getFileByPath(template)?.language).toBe('liquid');
    expect(vi.mocked(fs.existsSync).mock.calls).not.toContainEqual([path.join(root, marker)]);
  });
});
