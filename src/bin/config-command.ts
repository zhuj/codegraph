import * as fs from 'fs';
import * as path from 'path';
import { isDeepStrictEqual } from 'util';
import type { Command } from 'commander';
import { findNearestCodeGraphRoot, getCodeGraphDir } from '../directory';
import { EXTENSION_MAP, isLanguageSupported } from '../extraction/grammars';
import {
  loadDeprioritizePatterns, loadExcludePatterns, loadExtensionOverrides, loadIncludeIgnoredPatterns,
  loadIncludePatterns,
} from '../project-config';
import { LANGUAGES } from '../types';
import { FileLock } from '../utils';
import {
  editWorkspaceConfig, getWorkspaceConfigPath, loadBackgroundConfig, loadScanDirectories,
  normalizeScanDirectories, type BackgroundConfig, type WorkspaceConfig,
} from '../workspace-config';

const listLoaders = {
  directories: loadScanDirectories,
  exclude: loadExcludePatterns,
  include: loadIncludePatterns,
  includeIgnored: loadIncludeIgnoredPatterns,
  deprioritize: loadDeprioritizePatterns,
};
type ListKey = keyof typeof listLoaders;
type Key =
  | { kind: 'list'; field: ListKey }
  | { kind: 'background'; field?: keyof BackgroundConfig }
  | { kind: 'extensions'; field?: string };
type Mutation = 'set' | 'add' | 'remove' | 'unset';
interface Options {
  path?: string;
  json?: boolean;
  quiet?: boolean;
}

function extensionKey(raw: string): string {
  const name = raw.trim().toLowerCase().replace(/^\./, '');
  if (!name || /[.\s/\\\0]/.test(name)) throw new Error(`Invalid file extension: ${JSON.stringify(raw)}`);
  return '.' + name;
}

function settingKey(raw: string): Key {
  if (Object.hasOwn(listLoaders, raw)) return { kind: 'list', field: raw as ListKey };
  if (raw === 'background') return { kind: 'background' };
  if (raw === 'background.enabled') return { kind: 'background', field: 'enabled' };
  if (raw === 'background.intervalSeconds') return { kind: 'background', field: 'intervalSeconds' };
  if (raw === 'extensions') return { kind: 'extensions' };
  if (raw.startsWith('extensions.')) return { kind: 'extensions', field: extensionKey(raw.slice('extensions.'.length)) };
  throw new Error(`Unknown workspace setting: ${JSON.stringify(raw)}`);
}

function resolvedValue(root: string, key: Key): unknown {
  if (key.kind === 'list') return listLoaders[key.field](root);
  if (key.kind === 'background') {
    const background = loadBackgroundConfig(root);
    return key.field === undefined ? background : background[key.field];
  }
  const extensions = loadExtensionOverrides(root);
  return key.field === undefined ? extensions : extensions[key.field] ?? EXTENSION_MAP[key.field] ?? null;
}

function resolvedConfig(root: string): Required<WorkspaceConfig> {
  return {
    directories: loadScanDirectories(root),
    exclude: loadExcludePatterns(root),
    include: loadIncludePatterns(root),
    includeIgnored: loadIncludeIgnoredPatterns(root),
    deprioritize: loadDeprioritizePatterns(root),
    extensions: loadExtensionOverrides(root),
    background: loadBackgroundConfig(root),
  };
}

function jsonValue(raw: string): unknown {
  try { return JSON.parse(raw); }
  catch (error) { throw new Error('Expected a JSON value for this setting', { cause: error }); }
}

function jsonObject(raw: string): Record<string, unknown> {
  const value = jsonValue(raw);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected a JSON object');
  return value as Record<string, unknown>;
}

function languageName(value: unknown): string {
  const language = LANGUAGES.find(name => value === name);
  if (!language || !isLanguageSupported(language)) throw new Error('Expected a supported CodeGraph language name');
  return language;
}

function listPatch(root: string, current: Readonly<WorkspaceConfig>, key: ListKey, action: Mutation, raw: string): Partial<WorkspaceConfig> | null {
  if (action === 'unset') return { [key]: undefined };
  if (action === 'set') {
    const next = jsonValue(raw);
    if (!Array.isArray(next) || next.some(item => typeof item !== 'string')) {
      throw new Error(`${key} requires a JSON array of strings`);
    }
    return { [key]: next };
  }
  const value = raw.trim();
  if (!value || value.includes('\0')) throw new Error(`${key} requires a non-empty value`);
  const entry = key === 'directories' ? normalizeScanDirectories([value], getWorkspaceConfigPath(root))[0] : value;
  const entries = current[key] ?? listLoaders[key](root);
  if (entry === undefined || entries.includes(entry) === (action === 'add')) return null;
  return { [key]: action === 'add' ? [...entries, entry] : entries.filter(item => item !== entry) };
}

function backgroundPatch(current: Readonly<WorkspaceConfig>, key: keyof BackgroundConfig | undefined, action: 'set' | 'unset', raw: string): Partial<WorkspaceConfig> {
  if (key === undefined && action === 'unset') return { background: undefined };
  const values = key === undefined ? jsonObject(raw) : { ...current.background };
  if (key !== undefined) {
    if (action === 'unset') delete values[key];
    else values[key] = jsonValue(raw);
  }
  const background: Partial<BackgroundConfig> = {};
  for (const [field, value] of Object.entries(values)) {
    if (field === 'enabled' && typeof value === 'boolean') background.enabled = value;
    else if (field === 'intervalSeconds' && typeof value === 'number') background.intervalSeconds = value;
    else throw new Error(`Invalid background setting: ${JSON.stringify(field)} (enabled must be boolean; intervalSeconds must be numeric)`);
  }
  return { background: key !== undefined && action === 'unset' && Object.keys(background).length === 0 ? undefined : background };
}

function extensionPatch(current: Readonly<WorkspaceConfig>, key: string | undefined, action: 'set' | 'unset', raw: string): Partial<WorkspaceConfig> | null {
  if (key === undefined) {
    if (action === 'unset') return { extensions: undefined };
    return { extensions: Object.fromEntries(Object.entries(jsonObject(raw)).map(([name, value]) =>
      [extensionKey(name), languageName(value)])) };
  }
  const extensions = { ...current.extensions };
  const matches = Object.keys(extensions).filter(name => {
    const normalized = name.trim().toLowerCase();
    return normalized === key || '.' + normalized === key;
  });
  if (action === 'set') extensions[matches.at(-1) ?? key] = languageName(raw);
  else {
    if (matches.length === 0) return null;
    for (const name of matches) delete extensions[name];
  }
  return { extensions: Object.keys(extensions).length === 0 ? undefined : extensions };
}

function mutate(root: string, key: Key, action: Mutation, raw: string): boolean {
  if ((action === 'add' || action === 'remove') && key.kind !== 'list') {
    throw new Error(`${action} is only supported for list settings`);
  }
  const marker = getCodeGraphDir(root);
  const dataDir = fs.realpathSync.native(marker);
  const lock = new FileLock(path.join(dataDir, 'codegraph.lock'));
  return lock.withLock(() => {
    let previous: Readonly<WorkspaceConfig> | undefined;
    const next = editWorkspaceConfig(root, current => {
      if (fs.realpathSync.native(marker) !== dataDir) throw new Error('Workspace data directory changed; retry');
      previous = current;
      if (key.kind === 'list') return listPatch(root, current, key.field, action, raw);
      if (action !== 'set' && action !== 'unset') return null;
      return key.kind === 'background' ? backgroundPatch(current, key.field, action, raw)
        : extensionPatch(current, key.field, action, raw);
    });
    return !isDeepStrictEqual(next, previous);
  });
}

function workspace(config: Command, run: (root: string, options: Options) => void): void {
  const options = config.opts<Options>();
  try {
    const start = options.path ?? process.cwd();
    const root = findNearestCodeGraphRoot(start);
    if (!root) throw new Error(`No CodeGraph workspace at or above ${path.resolve(start)}`);
    run(root, options);
  } catch (error) {
    config.error(error instanceof Error ? error.message : String(error), { code: 'codegraph.config' });
  }
}

export function registerConfigCommand(program: Command): void {
  const config = program.command('config')
    .description('Read or edit local workspace settings without syncing the index')
    .option('-p, --path <path>', 'Start the workspace search at this path')
    .option('--json', 'Write JSON output')
    .option('-q, --quiet', 'Suppress mutation output')
    .addHelpText('after', '\nUse JSON arrays and objects for set, e.g. config set directories \'["src"]\'.\n' +
      'Use background.enabled, background.intervalSeconds, or extensions..ext for individual settings.');
  const write = (text: string) => {
    const output = `${text}\n`;
    const { writeOut } = config.configureOutput();
    if (writeOut) writeOut(output);
    else process.stdout.write(output);
  };

  config.command('list').description('Show effective workspace settings').action(() => {
    workspace(config, (root, options) => {
      const values = resolvedConfig(root);
      write(options.json ? JSON.stringify(values, null, 2) : Object.entries(values)
        .map(([key, value]) => `${key}: ${JSON.stringify(value)}`).join('\n'));
    });
  });
  const get = (key: string) => workspace(config, (root, options) => {
    const value = resolvedValue(root, settingKey(key));
    write(!options.json && typeof value === 'string' ? value : JSON.stringify(value));
  });
  config.command('get <key>').description('Show the effective value of a setting').action(get);

  const edit = (action: Mutation, key: string, raw = '') => workspace(config, (root, options) => {
    const changed = mutate(root, settingKey(key), action, raw);
    if (options.quiet) return;
    write(options.json ? JSON.stringify({ changed }) : changed
      ? 'Saved workspace configuration.' : 'Workspace configuration unchanged.');
  });
  config.command('set <key> <value>').description('Replace a setting with a typed value').action((key: string, raw: string) => edit('set', key, raw));
  config.command('add <key> <value>').description('Append a value to a list setting').action((key: string, raw: string) => edit('add', key, raw));
  config.command('remove <key> <value>').description('Remove a value from a list setting').action((key: string, raw: string) => edit('remove', key, raw));
  config.command('unset <key>').description('Remove the local override for a setting').action((key: string) => edit('unset', key));

  const directories = config.command('directories').description('Manage allowed scan directories');
  directories.command('list').description('Show the effective scan directories').action(() => get('directories'));
  directories.command('add <directory>').description('Add a scan directory').action((dir: string) => edit('add', 'directories', dir));
  directories.command('remove <directory>').description('Remove a scan directory').action((dir: string) => edit('remove', 'directories', dir));
  directories.command('clear').description('Select no scan directories').action(() => edit('set', 'directories', '[]'));
}
