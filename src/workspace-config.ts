/** Local workspace settings stored beside the index, including symlinked data dirs. */
import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { isDeepStrictEqual } from 'util';
import { Document, isMap, isScalar, isSeq, parseDocument } from 'yaml';
import { getCodeGraphDir } from './directory';

export const WORKSPACE_CONFIG_FILENAME = 'config.yaml';

export interface BackgroundConfig {
  enabled: boolean;
  intervalSeconds: number;
}

export interface WorkspaceConfig {
  directories?: string[];
  exclude?: string[];
  include?: string[];
  includeIgnored?: string[];
  deprioritize?: string[];
  extensions?: Record<string, string>;
  background?: Partial<BackgroundConfig>;
}

const DEFAULT_DIRECTORIES = Object.freeze(['.']) as unknown as string[];
const DEFAULT_BACKGROUND: BackgroundConfig = Object.freeze({ enabled: true, intervalSeconds: 600 });
const MAX_CONFIG_BYTES = 1024 * 1024;
const MAX_INTERVAL_SECONDS = Math.floor(0x7fffffff / 1000);
const KEYS = new Set(['directories', 'exclude', 'include', 'includeIgnored', 'deprioritize', 'extensions', 'background']);
const cache = new Map<string, { stamp: string; config: WorkspaceConfig }>();

export class WorkspaceConfigError extends Error {
  constructor(file: string, message: string) {
    super(`Invalid workspace config ${file}: ${message}`);
    this.name = 'WorkspaceConfigError';
  }
}

export function getWorkspaceConfigPath(rootDir: string): string {
  return path.join(getCodeGraphDir(rootDir), WORKSPACE_CONFIG_FILENAME);
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function strings(value: unknown, field: string, file: string): string[] {
  const invalid = () => new WorkspaceConfigError(file, `${field} must be an array of non-empty strings`);
  if (!Array.isArray(value)) throw invalid();
  const result: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string' || !entry.trim() || entry.includes('\0')) throw invalid();
    result.push(entry.trim());
  }
  return result;
}

/** Validate and normalize workspace-relative scan roots, retaining input order. */
export function normalizeScanDirectories(value: unknown, file: string): string[] {
  const values = new Set(strings(value, 'directories', file).map((entry) => {
    const normalized = entry.replace(/\\/g, '/');
    if (path.posix.isAbsolute(normalized) || path.win32.isAbsolute(entry) || /^[A-Za-z]:/.test(entry) ||
        normalized.split('/').includes('..') || /[*?\[\]{}]/.test(normalized)) {
      throw new WorkspaceConfigError(file, `directories entry ${JSON.stringify(entry)} must be a relative directory path without ".." or glob patterns`);
    }
    return normalizeRelativeDirectory(normalized);
  }));
  // An overlapping root must not produce duplicate scan work. An empty list
  // intentionally selects nothing; it never falls back to the whole workspace.
  if (values.has('.')) return ['.'];
  return [...values].filter(dir => {
    for (let end = dir.indexOf('/'); end !== -1; end = dir.indexOf('/', end + 1)) {
      if (values.has(dir.slice(0, end))) return false;
    }
    return true;
  });
}

function normalizeRelativeDirectory(entry: string): string {
  return path.posix.normalize(entry).replace(/\/$/, '') || '.';
}

function parseConfigDocument(file: string, raw: string): Document {
  try { return parseDocument(raw, { uniqueKeys: true }); }
  catch (error) { throw new WorkspaceConfigError(file, error instanceof Error ? error.message : String(error)); }
}

function readDocumentConfig(file: string, doc: Document): WorkspaceConfig {
  try {
    if (doc.errors.length > 0) throw doc.errors[0];
    // Aliases are allowed but bounded, so a compact alias expansion cannot
    // turn a local config load into an unbounded allocation.
    return validateConfig(file, doc.toJS({ maxAliasCount: 100 }));
  } catch (error) {
    if (error instanceof WorkspaceConfigError) throw error;
    throw new WorkspaceConfigError(file, error instanceof Error ? error.message : String(error));
  }
}

function validateConfig(file: string, parsed: unknown): WorkspaceConfig {
  if (parsed == null) return {};
  if (!record(parsed)) throw new WorkspaceConfigError(file, 'the document must be a mapping');
  for (const key of Object.keys(parsed)) {
    if (!KEYS.has(key)) throw new WorkspaceConfigError(file, `unknown setting ${JSON.stringify(key)}`);
  }
  const result: WorkspaceConfig = {};
  if ('directories' in parsed) result.directories = normalizeScanDirectories(parsed.directories, file);
  for (const key of ['exclude', 'include', 'includeIgnored', 'deprioritize'] as const) {
    if (key in parsed) result[key] = strings(parsed[key], key, file);
  }
  if ('extensions' in parsed) {
    if (!record(parsed.extensions) || Object.values(parsed.extensions).some((v) => typeof v !== 'string')) {
      throw new WorkspaceConfigError(file, 'extensions must map file extensions to language names');
    }
    result.extensions = parsed.extensions as Record<string, string>;
  }
  if ('background' in parsed) {
    const value = parsed.background;
    if (!record(value)) throw new WorkspaceConfigError(file, 'background must be a mapping');
    for (const key of Object.keys(value)) {
      if (key !== 'enabled' && key !== 'intervalSeconds') {
        throw new WorkspaceConfigError(file, `unknown background setting ${JSON.stringify(key)}`);
      }
    }
    if ('enabled' in value && typeof value.enabled !== 'boolean') {
      throw new WorkspaceConfigError(file, 'background.enabled must be true or false');
    }
    if ('intervalSeconds' in value && (typeof value.intervalSeconds !== 'number' ||
        !Number.isFinite(value.intervalSeconds) || value.intervalSeconds < 0 ||
        (value.intervalSeconds > 0 && value.intervalSeconds < 0.001) || value.intervalSeconds > MAX_INTERVAL_SECONDS)) {
      throw new WorkspaceConfigError(file, `background.intervalSeconds must be 0 (disabled) or a finite number between 0.001 and ${MAX_INTERVAL_SECONDS}`);
    }
    result.background = value as Partial<BackgroundConfig>;
  }
  return result;
}

function configStamp(stat: fs.Stats): string {
  return `${stat.dev}:${stat.ino}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}`;
}

/** Bound the actual descriptor read, including a file replaced or grown after stat. */
function readConfigText(file: string, fd: number, stat: fs.Stats | fs.BigIntStats): string {
  if (!stat.isFile()) throw new WorkspaceConfigError(file, 'expected a regular YAML file');
  if (stat.size > MAX_CONFIG_BYTES) throw new WorkspaceConfigError(file, 'file exceeds the 1 MiB size limit');
  const buffer = Buffer.alloc(Math.min(Math.max(Number(stat.size) + 1, 4096), 64 * 1024));
  const chunks: Buffer[] = [];
  let size = 0;
  while (size <= MAX_CONFIG_BYTES) {
    const n = fs.readSync(fd, buffer, 0, Math.min(buffer.length, MAX_CONFIG_BYTES + 1 - size), null);
    if (n === 0) break;
    size += n;
    if (size > MAX_CONFIG_BYTES) throw new WorkspaceConfigError(file, 'file exceeds the 1 MiB size limit');
    chunks.push(Buffer.from(buffer.subarray(0, n)));
  }
  return Buffer.concat(chunks, size).toString('utf8');
}

/** Missing YAML is compatible with legacy projects; invalid YAML fails closed. */
export function loadWorkspaceConfig(rootDir: string): WorkspaceConfig | null {
  const file = getWorkspaceConfigPath(rootDir);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      cache.delete(file);
      return null;
    }
    throw new WorkspaceConfigError(file, error instanceof Error ? error.message : String(error));
  }
  if (!stat.isFile()) throw new WorkspaceConfigError(file, 'expected a regular YAML file');
  if (stat.size > MAX_CONFIG_BYTES) throw new WorkspaceConfigError(file, 'file exceeds the 1 MiB size limit');
  const stamp = configStamp(stat);
  const entry = cache.get(file);
  if (entry?.stamp === stamp) return entry.config;
  let raw: string;
  let openedStamp: string;
  try {
    // O_NONBLOCK prevents a path replaced with a FIFO from hanging in open().
    // A symlink to a regular config remains readable; edits reject file links.
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    try {
      const opened = fs.fstatSync(fd);
      raw = readConfigText(file, fd, opened);
      openedStamp = configStamp(opened);
    } finally { fs.closeSync(fd); }
  } catch (error) {
    if (error instanceof WorkspaceConfigError) throw error;
    throw new WorkspaceConfigError(file, error instanceof Error ? error.message : String(error));
  }
  const config = readDocumentConfig(file, parseConfigDocument(file, raw));
  cache.set(file, { stamp: openedStamp, config });
  return config;
}

export function loadScanDirectories(rootDir: string): string[] {
  return loadWorkspaceConfig(rootDir)?.directories ?? DEFAULT_DIRECTORIES;
}

export function hasExplicitScanDirectories(rootDir: string): boolean {
  return loadWorkspaceConfig(rootDir)?.directories !== undefined;
}

export function hasBackgroundConfig(rootDir: string): boolean {
  return loadWorkspaceConfig(rootDir)?.background !== undefined;
}

export function loadBackgroundConfig(rootDir: string): BackgroundConfig {
  const config = loadWorkspaceConfig(rootDir)?.background;
  if (!config) return DEFAULT_BACKGROUND;
  const intervalSeconds = config.intervalSeconds ?? DEFAULT_BACKGROUND.intervalSeconds;
  return { enabled: (config.enabled ?? true) && intervalSeconds !== 0, intervalSeconds };
}

/** Directory paths may be ancestors of selected roots so walkers can reach them. */
export function matchesScanDirectories(relativePath: string, selected: readonly string[], isDirectory = false): boolean {
  const rel = relativePath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/$/, '');
  if (selected.includes('.')) return true;
  return selected.some((dir) => (isDirectory && rel === dir) || rel.startsWith(dir + '/') ||
    (isDirectory && (rel === '' || dir.startsWith(rel + '/'))));
}

export function clearWorkspaceConfigCache(): void {
  cache.clear();
}

function fileStamp(stat: fs.BigIntStats | undefined): string | undefined {
  return stat && `${stat.dev}:${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.size}`;
}

function readForEdit(file: string, stat: fs.BigIntStats | undefined): string {
  if (!stat) return '';
  if (!stat.isFile()) throw new WorkspaceConfigError(file, 'expected a regular YAML file, not a symlink');
  if (stat.size > MAX_CONFIG_BYTES) throw new WorkspaceConfigError(file, 'file exceeds the 1 MiB size limit');
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  const fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    if (fileStamp(opened) !== fileStamp(stat)) {
      throw new WorkspaceConfigError(file, 'file changed during edit; retry');
    }
    return readConfigText(file, fd, opened);
  } finally { fs.closeSync(fd); }
}

/** Replace the field's value while retaining YAML nodes for unaffected entries. */
function updateDocument(doc: Document, key: string, value: unknown): void {
  if (value === undefined) {
    doc.delete(key);
    return;
  }
  const existing = doc.get(key, true);
  if (isMap(existing) && record(value)) {
    for (const { key: child } of [...existing.items]) {
      if (!isScalar(child) || typeof child.value !== 'string') {
        doc.set(key, doc.createNode(value));
        return;
      }
      if (!Object.hasOwn(value, child.value)) existing.delete(child);
    }
    for (const [child, next] of Object.entries(value)) {
      if (existing.get(child) !== next) existing.set(child, next);
    }
  } else if (isSeq(existing) && Array.isArray(value)) {
    const entries = new Map<string, { nodes: typeof existing.items; index: number }>();
    for (const node of existing.items) {
      if (isScalar(node) && typeof node.value === 'string') {
        const trimmed = node.value.trim();
        const text = key === 'directories' ? normalizeRelativeDirectory(trimmed.replace(/\\/g, '/')) : trimmed;
        const matches = entries.get(text);
        if (matches) matches.nodes.push(node);
        else entries.set(text, { nodes: [node], index: 0 });
      }
    }
    existing.items = value.map(next => {
      const matches = entries.get(next);
      return (matches && matches.nodes[matches.index++]) ?? doc.createNode(next);
    });
  } else {
    doc.set(key, doc.createNode(value));
  }
}

/** Edit fresh workspace YAML atomically. Callers coordinate with index writers via their own FileLock. */
export function editWorkspaceConfig(rootDir: string, edit: (current: Readonly<WorkspaceConfig>) => Partial<WorkspaceConfig> | null): WorkspaceConfig {
  const configuredFile = getWorkspaceConfigPath(rootDir);
  const marker = path.dirname(configuredFile);
  // Resolve a symlinked data directory once; never rename through the marker.
  const dataDir = fs.realpathSync.native(marker);
  const dataStat = fs.statSync(dataDir, { bigint: true });
  if (!dataStat.isDirectory()) throw new WorkspaceConfigError(configuredFile, 'expected a data directory');
  const file = path.join(dataDir, WORKSPACE_CONFIG_FILENAME);
  const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  const doc = parseConfigDocument(configuredFile, readForEdit(file, stat));
  const current = readDocumentConfig(configuredFile, doc);
  const patch = edit(structuredClone(current));
  if (patch === null) return current;
  const keys = Object.getOwnPropertyNames(patch);
  const candidate = { ...current };
  for (const key of keys) {
    if (!KEYS.has(key)) throw new WorkspaceConfigError(configuredFile, `unknown setting ${JSON.stringify(key)}`);
    const field = key as keyof WorkspaceConfig;
    const value = patch[field];
    if (value === undefined) delete candidate[field];
    else Object.assign(candidate, { [field]: value });
  }
  const next = validateConfig(configuredFile, candidate);
  if (isDeepStrictEqual(next, current)) return current;

  if (!isMap(doc.contents)) {
    const contents = doc.createNode({});
    contents.commentBefore = doc.contents?.commentBefore;
    contents.comment = doc.contents?.comment;
    doc.contents = contents;
  }
  for (const key of keys) {
    const field = key as keyof WorkspaceConfig;
    if (!isDeepStrictEqual(next[field], current[field])) updateDocument(doc, key, next[field]);
  }
  // Editing an anchored node can affect an unrelated setting. Refuse instead
  // of persisting a config that differs from the requested top-level patch.
  if (!isDeepStrictEqual(readDocumentConfig(configuredFile, doc), next)) {
    throw new WorkspaceConfigError(configuredFile, 'an alias would change another setting; edit YAML directly');
  }
  const output = doc.toString();
  if (Buffer.byteLength(output) > MAX_CONFIG_BYTES) {
    throw new WorkspaceConfigError(configuredFile, 'file exceeds the 1 MiB size limit');
  }

  const assertUnchanged = () => {
    const liveDir = fs.statSync(dataDir, { bigint: true, throwIfNoEntry: false });
    if (fs.realpathSync.native(marker) !== dataDir || liveDir?.dev !== dataStat.dev || liveDir.ino !== dataStat.ino) {
      throw new WorkspaceConfigError(configuredFile, 'data directory changed during edit; retry');
    }
    if (fileStamp(fs.lstatSync(file, { bigint: true, throwIfNoEntry: false })) !== fileStamp(stat)) {
      throw new WorkspaceConfigError(configuredFile, 'file changed during edit; retry');
    }
  };
  assertUnchanged();
  const temp = path.join(dataDir, `.${WORKSPACE_CONFIG_FILENAME}.${randomUUID()}.tmp`);
  const fd = fs.openSync(temp, 'wx', 0o600);
  try {
    try { fs.writeFileSync(fd, output); } finally { fs.closeSync(fd); }
    assertUnchanged();
    fs.renameSync(temp, file);
  } finally {
    try { fs.unlinkSync(temp); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  clearWorkspaceConfigCache();
  return next;
}

/** Create the editable defaults once; never replace an existing user config. */
export function ensureWorkspaceConfig(rootDir: string, initialDirectories?: readonly string[]): boolean {
  const file = getWorkspaceConfigPath(rootDir);
  if (fs.lstatSync(file, { throwIfNoEntry: false })) return false;
  const selected = initialDirectories === undefined ? undefined : normalizeScanDirectories(initialDirectories, file);
  const roots = selected === undefined ? 'directories:\n  - .\n' : new Document({ directories: selected }).toString();
  const contents = `# Paths are relative to the workspace containing this data directory.
# A symlinked .codegraph does not change that base directory.
${roots}
# Optional gitignore-style exclusions (built-in exclusions already apply).
# Uncomment to replace the legacy codegraph.json exclude list:
# exclude:
#   - node_modules
#   - vendor/generated

# Applies only to automatic scans and syncs; manual index/sync runs immediately.
# Set enabled: false or intervalSeconds: 0 to disable background work.
background:
  enabled: true
  intervalSeconds: ${DEFAULT_BACKGROUND.intervalSeconds}
`;
  if (Buffer.byteLength(contents) > MAX_CONFIG_BYTES) {
    throw new WorkspaceConfigError(file, 'file exceeds the 1 MiB size limit');
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try { fs.writeFileSync(file, contents, { flag: 'wx', mode: 0o600 }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }
  clearWorkspaceConfigCache();
  return true;
}
