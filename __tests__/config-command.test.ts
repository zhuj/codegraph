import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Command } from 'commander';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { registerConfigCommand } from '../src/bin/config-command';
import { getCodeGraphDir } from '../src/directory';
import { FileLock } from '../src/utils';
import { clearWorkspaceConfigCache, getWorkspaceConfigPath, loadWorkspaceConfig } from '../src/workspace-config';

let root: string;
let child: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-config-command-'));
  // TMPDIR itself can be inside a real workspace. Never resolve its marker.
  vi.stubEnv('CODEGRAPH_DIR', path.basename(root) + '-data');
  child = path.join(root, 'packages', 'one');
  fs.mkdirSync(child, { recursive: true });
});
afterEach(() => {
  clearWorkspaceConfigCache();
  fs.rmSync(root, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

async function run(...args: string[]): Promise<string> {
  let output = '';
  const program = new Command().exitOverride()
    .configureOutput({ writeOut: text => { output += text; }, writeErr: () => undefined });
  registerConfigCommand(program);
  await program.parseAsync(['config', ...args], { from: 'user' });
  return output;
}

function mark(project: string, contents?: string): void {
  fs.mkdirSync(getCodeGraphDir(project), { recursive: true });
  if (contents !== undefined) fs.writeFileSync(getWorkspaceConfigPath(project), contents);
}

describe('codegraph config', () => {
  it('lists every supported setting with effective defaults and legacy values', async () => {
    mark(root);
    fs.writeFileSync(path.join(root, 'codegraph.json'), '{"exclude":["legacy/"]}');

    const output = await run('--path', child, 'list', '--json');

    expect(JSON.parse(output)).toEqual({
      directories: ['.'], exclude: ['legacy/'], include: [], includeIgnored: [],
      deprioritize: [], extensions: {}, background: { enabled: true, intervalSeconds: 600 },
    });
    expect(fs.existsSync(getWorkspaceConfigPath(root))).toBe(false);
  });

  it('edits only the nearest workspace and never creates its index', async () => {
    mark(root, 'directories: [parent]\n');
    mark(child, 'directories: [child]\n');

    expect(await run('set', 'directories', '[]', '--path', child, '--quiet')).toBe('');

    expect(loadWorkspaceConfig(child)).toEqual({ directories: [] });
    expect(loadWorkspaceConfig(root)).toEqual({ directories: ['parent'] });
    expect(fs.readdirSync(getCodeGraphDir(child))).toEqual(['config.yaml']);
  });

  it('uses the existing index writer lock without changing the file on refusal', async () => {
    mark(root, 'directories: [src]\n');
    const lock = new FileLock(path.join(getCodeGraphDir(root), 'codegraph.lock'));
    lock.acquire();
    try {
      await expect(run('--path', root, 'set', 'directories', '[]')).rejects.toThrow(/locked/);
      expect(loadWorkspaceConfig(root)).toEqual({ directories: ['src'] });
    } finally { lock.release(); }
  });

  it('does not create a workspace where there is no marker', async () => {
    await expect(run('set', 'directories', '[]', '--path', child)).rejects.toThrow(/workspace/);
    expect(fs.existsSync(getCodeGraphDir(root))).toBe(false);
    expect(fs.existsSync(getCodeGraphDir(child))).toBe(false);
  });

  it('normalizes directory add/remove and keeps an empty list after removing the last root', async () => {
    mark(root, 'directories: [src] # preserve formatting on a no-op\n');
    const original = fs.readFileSync(getWorkspaceConfigPath(root), 'utf8');

    await run('--path', root, 'add', 'directories', './src/');
    await run('--path', root, 'remove', 'directories', 'missing');
    expect(fs.readFileSync(getWorkspaceConfigPath(root), 'utf8')).toBe(original);
    await run('--path', root, 'remove', 'directories', './src/');

    expect(loadWorkspaceConfig(root)).toEqual({ directories: [] });
  });

  it('lists and edits scan roots through the directories subcommands', async () => {
    mark(root, 'background: { enabled: false }\n');

    expect(JSON.parse(await run('--path', child, 'directories', 'list', '--json'))).toEqual(['.']);
    expect(JSON.parse(await run('directories', 'clear', '--path', child, '--json'))).toEqual({ changed: true });
    expect(JSON.parse(await run('directories', 'list', '--path', child))).toEqual([]);
    expect(await run('directories', 'add', './src/', '--path', child, '--quiet')).toBe('');
    expect(JSON.parse(await run('--path', child, 'directories', 'add', 'src', '--json'))).toEqual({ changed: false });
    expect(JSON.parse(await run('--path', child, 'directories', 'list'))).toEqual(['src']);
    await run('--path', child, 'directories', 'remove', './src/');

    expect(JSON.parse(await run('--path', child, 'directories', 'clear', '--json'))).toEqual({ changed: false });
    expect(loadWorkspaceConfig(root)).toEqual({ directories: [], background: { enabled: false } });
    expect(fs.readdirSync(getCodeGraphDir(root))).toEqual(['config.yaml']);
  });

  it('removes a legacy list entry by creating a YAML override and restores it on unset', async () => {
    mark(root);
    fs.writeFileSync(path.join(root, 'codegraph.json'), '{"exclude":["legacy/"]}');
    await run('--path', root, 'remove', 'exclude', 'legacy/');
    expect(loadWorkspaceConfig(root)).toEqual({ exclude: [] });
    await run('--path', root, 'unset', 'exclude');
    expect(JSON.parse(await run('--path', root, 'get', 'exclude', '--json'))).toEqual(['legacy/']);
  });

  it('sets typed background keys and gives effective values after unset or a zero interval', async () => {
    mark(root, 'background: { enabled: false, intervalSeconds: 30 }\n');
    await run('--path', root, 'unset', 'background.enabled');
    expect(loadWorkspaceConfig(root)).toEqual({ background: { intervalSeconds: 30 } });
    expect(JSON.parse(await run('--path', root, 'get', 'background.enabled', '--json'))).toBe(true);
    await run('--path', root, 'set', 'background.intervalSeconds', '0');
    expect(JSON.parse(await run('--path', root, 'get', 'background.enabled', '--json'))).toBe(false);
  });

  it('sets and unsets an extension override using a literal leading dot', async () => {
    mark(root, 'extensions:\n  .other: lua # keep mapping\n');
    await run('--path', root, 'set', 'extensions..example', 'typescript');
    expect(JSON.parse(await run('--path', root, 'get', 'extensions.example', '--json'))).toBe('typescript');
    await run('--path', root, 'unset', 'extensions..example');
    expect(loadWorkspaceConfig(root)).toEqual({ extensions: { '.other': 'lua' } });
    expect(await run('--path', root, 'get', 'extensions.example', '--json')).toBe('null\n');
    expect(fs.readFileSync(getWorkspaceConfigPath(root), 'utf8')).toContain('# keep mapping');
  });

  it.each([
    ['set', 'background.enabled', 'yes', /JSON value/], ['set', 'directories', '["../outside"]', /relative directory/],
    ['set', 'extensions.foo', 'unknown-language', /supported CodeGraph language/], ['add', 'background', 'true', /list settings/],
    ['set', 'unknown.setting', 'true', /Unknown workspace setting/], ['set', 'include', '{"not":"a list"}', /array of strings/],
  ])('rejects an invalid mutation (%s %s)', async (action, key, value, error) => {
    mark(root);
    await expect(run('--path', root, action, key, value)).rejects.toThrow(error);
    expect(fs.readdirSync(getCodeGraphDir(root))).toEqual([]);
  });
});
