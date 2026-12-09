import * as fs from 'fs';
import * as path from 'path';
import type { QueryBuilder } from './db/queries';
import type { SyncResult } from './extraction';
import { LANGUAGES, type Language, type Node } from './types';
import { escapesRoot, isMissingPathError } from './utils';

/** Return a project-relative directory without following a directory alias. */
export function localSyncDirectory(root: string, requested: string, hasIndexedFiles: (dir: string) => boolean): string {
  const absolute = path.resolve(root, requested);
  const relative = path.relative(root, absolute);
  if (!relative || escapesRoot(relative)) {
    throw new Error('--local must name a subdirectory of the indexed project.');
  }
  const directory = relative.split(path.sep).join('/');
  const realRoot = fs.realpathSync(root);
  let resolved = realRoot;
  for (const part of relative.split(path.sep)) {
    resolved = path.join(resolved, part);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(resolved);
    } catch (error) {
      if (!isMissingPathError(error)) throw error;
      if (hasIndexedFiles(directory)) return directory;
      throw new Error(`Local sync directory does not exist: ${directory}`);
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new Error(`--local requires a real subdirectory, not a file or symlink: ${directory}`);
    }
  }
  return directory;
}

interface BeforeLocalSync {
  readonly language: Language | null;
  readonly hadNodes: boolean;
  readonly definitions: readonly string[];
  readonly reExports: readonly string[];
  readonly importers: readonly ModuleImporter[];
  readonly routes: readonly Node[];
}

type ModuleImporter = ReturnType<QueryBuilder['getImportsInto']>[number];
type DeferredRemoval = { path: string; language: Language; previousImporters: readonly ModuleImporter[] };

const FIRST_KEY = 'local_sync_file:';
const AFTER_LAST_KEY = 'local_sync_file;';

function parseRoute(value: unknown, filePath: string, language: Language): Node {
  if (!value || typeof value !== 'object' ||
    !('id' in value) || typeof value.id !== 'string' ||
    !('name' in value) || typeof value.name !== 'string' ||
    !('qualifiedName' in value) || typeof value.qualifiedName !== 'string' ||
    !('startLine' in value) || typeof value.startLine !== 'number' ||
    !('endLine' in value) || typeof value.endLine !== 'number' ||
    !('startColumn' in value) || typeof value.startColumn !== 'number' ||
    !('endColumn' in value) || typeof value.endColumn !== 'number' ||
    !('updatedAt' in value) || typeof value.updatedAt !== 'number') {
    throw new Error('Invalid local sync route journal; run "codegraph index" to rebuild.');
  }
  const { id, name, qualifiedName, startLine, endLine, startColumn, endColumn, updatedAt } = value;
  const signature = 'signature' in value && typeof value.signature === 'string' ? value.signature : undefined;
  return { id, kind: 'route', name, qualifiedName, filePath, language, startLine, endLine, startColumn, endColumn, updatedAt, signature };
}

function parseModuleImporter(value: unknown): ModuleImporter {
  if (value && typeof value === 'object' && 'filePath' in value && typeof value.filePath === 'string' &&
      'language' in value && 'refName' in value && (typeof value.refName === 'string' || value.refName === null)) {
    const language = LANGUAGES.find((candidate) => candidate === value.language);
    if (language) return { filePath: value.filePath, language, refName: value.refName };
  }
  throw new Error('Invalid local sync importer journal; run "codegraph index" to rebuild.');
}

function parseBefore(raw: string, filePath: string): BeforeLocalSync {
  const value: unknown = JSON.parse(raw);
  if (!value || typeof value !== 'object' || !('language' in value) ||
    !('hadNodes' in value) || typeof value.hadNodes !== 'boolean' ||
    !('definitions' in value) || !Array.isArray(value.definitions) ||
    !('reExports' in value) || !Array.isArray(value.reExports) ||
    !('importers' in value) || !Array.isArray(value.importers) ||
    !('routes' in value) || !Array.isArray(value.routes)) {
    throw new Error('Invalid local sync journal; run "codegraph index" to rebuild.');
  }
  const language = LANGUAGES.find((candidate) => candidate === value.language) ?? null;
  const definitions = value.definitions.filter((pair: unknown): pair is string => typeof pair === 'string');
  const reExports = value.reExports.filter((pair: unknown): pair is string => typeof pair === 'string');
  const importers = value.importers.map(parseModuleImporter);
  const routes = language ? value.routes.map((route: unknown) => parseRoute(route, filePath, language)) : [];
  return { language, hadNodes: value.hadNodes, definitions, reExports, importers, routes };
}

/** Keep the first baseline across repeated local syncs and process restarts. */
export class LocalSyncJournal {
  constructor(private readonly queries: QueryBuilder) {}

  remember(filePath: string): void {
    const key = FIRST_KEY + filePath;
    if (this.queries.getMetadata(key) !== null) return;
    const file = this.queries.getFileByPath(filePath);
    const nodes = file ? this.queries.getNodesByFile(filePath) : [];
    const before: BeforeLocalSync = {
      language: file?.language ?? null,
      hadNodes: (file?.nodeCount ?? 0) > 0,
      definitions: file ? [...this.queries.getNodeNamePairsByFiles([filePath])] : [],
      reExports: file ? [...this.queries.getReExportStatementsByFiles([filePath])] : [],
      // The import edges disappear with a deleted module; save the sites without reading their files.
      importers: file ? this.queries.getImportsInto(`file:${filePath}`, filePath) : [],
      routes: nodes.filter((node) => node.kind === 'route'),
    };
    this.queries.setMetadata(key, JSON.stringify(before));
  }

  read(): Map<string, BeforeLocalSync> {
    const entries = new Map<string, BeforeLocalSync>();
    for (const { key, value } of this.queries.getMetadataInRange(FIRST_KEY, AFTER_LAST_KEY)) {
      const filePath = key.slice(FIRST_KEY.length);
      entries.set(filePath, parseBefore(value, filePath));
    }
    return entries;
  }

  /** Feed local edits through the ordinary cross-file resolution and retry passes. */
  merge(result: SyncResult, baseline: ReadonlyMap<string, BeforeLocalSync>): DeferredRemoval[] {
    const changed = new Set(result.changedFilePaths);
    const added = new Set(result.addedFilePaths);
    const removed = new Set(result.removedFilePaths);
    const reExports = new Set(result.reExportsChangedFilePaths);
    const definitions = new Set(result.definitionDelta);
    const deferredRemovals: DeferredRemoval[] = [];
    const definitionsBefore = new Set<string>();
    const reExportsBefore = new Set<string>();
    const modifiedModules: string[] = [];
    const currentPaths: string[] = [];
    for (const [filePath, before] of baseline) {
      for (const pair of before.definitions) definitionsBefore.add(pair);
      const file = this.queries.getFileByPath(filePath);
      if (!file) {
        if (before.language) {
          removed.add(filePath);
          deferredRemovals.push({ path: filePath, language: before.language, previousImporters: before.importers });
        }
        continue;
      }
      currentPaths.push(filePath);
      changed.add(filePath);
      if (!before.language || (!before.hadNodes && file.nodeCount > 0)) added.add(filePath);
      else if (file.language === 'typescript' || file.language === 'tsx' || file.language === 'javascript' || file.language === 'jsx') {
        modifiedModules.push(filePath);
        for (const pair of before.reExports) reExportsBefore.add(pair);
      }
    }
    const pairName = (pair: string) => pair.slice(pair.indexOf('\0') + 1);
    const pairFile = (pair: string) => pair.slice(0, pair.indexOf('\0'));
    const definitionsAfter = this.queries.getNodeNamePairsByFiles(currentPaths);
    for (const pair of definitionsBefore) if (!definitionsAfter.has(pair)) definitions.add(pairName(pair));
    for (const pair of definitionsAfter) if (!definitionsBefore.has(pair)) definitions.add(pairName(pair));
    const reExportsAfter = this.queries.getReExportStatementsByFiles(modifiedModules);
    for (const pair of reExportsBefore) if (!reExportsAfter.has(pair)) reExports.add(pairFile(pair));
    for (const pair of reExportsAfter) if (!reExportsBefore.has(pair)) reExports.add(pairFile(pair));
    if (changed.size) result.changedFilePaths = [...changed];
    if (added.size) result.addedFilePaths = [...added];
    if (removed.size) result.removedFilePaths = [...removed];
    if (reExports.size) result.reExportsChangedFilePaths = [...reExports];
    if (definitions.size) result.definitionDelta = [...definitions];
    return deferredRemovals;
  }

  clear(): void {
    this.queries.deleteMetadataInRange(FIRST_KEY, AFTER_LAST_KEY);
  }
}
