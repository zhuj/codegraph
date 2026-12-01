import * as fs from 'fs';
import * as path from 'path';
import { DATABASE_FILENAME } from './db';
import { findNearestCodeGraphRoot, getCodeGraphDir, isCodeGraphDataDir, unsafeConfiguredIndexRootReason } from './directory';
import type { QueryBuilder } from './db/queries';
import { assertRegularDatabaseFile } from './db/sqlite-adapter';
import type { IndexProgress, RegistrationScan, SyncResult } from './extraction';
import type { ProgressActivity } from './progress-activity';
import { escapesRoot } from './utils';
import { editWorkspaceConfig, loadScanDirectories } from './workspace-config';

export interface WorkspaceRegistrationOptions {
  readonly allowInitialize?: boolean;
  /** Canonical workspace already authorized by the MCP session. */
  readonly expectedWorkspaceRoot?: string;
  readonly onProgress?: (progress: IndexProgress) => void;
  readonly activity?: ProgressActivity;
}

export interface WorkspaceRegistrationResult {
  readonly workspaceRoot: string;
  readonly directory: string;
  readonly initialized: boolean;
  readonly added: boolean;
  readonly filesAdded: number;
  readonly filesModified: number;
}

interface RegistrationDirectory {
  readonly workspaceRoot: string;
  readonly directory: string;
}

export interface WorkspaceRegistrationRequest extends RegistrationDirectory {
  readonly options: WorkspaceRegistrationOptions;
  readonly validate: () => void;
  readonly ensureDataDirectory: () => string;
}

function realDirectory(dir: string): string {
  try {
    const real = fs.realpathSync.native(dir);
    if (fs.statSync(real).isDirectory()) return real;
  } catch (error) {
    throw new Error(`Expected an existing directory for workspace registration: ${dir}`, { cause: error });
  }
  throw new Error(`Expected an existing directory for workspace registration: ${dir}`);
}

function targetDirectory(start: string): RegistrationDirectory {
  const realStart = realDirectory(start);
  const lexicalRoot = findNearestCodeGraphRoot(start);
  // Honor the lexical workspace first so an in-workspace alias cannot switch
  // to a different workspace by pointing at a directory beyond its boundary.
  const workspaceRoot = realDirectory(lexicalRoot ?? findNearestCodeGraphRoot(realStart) ?? realStart);
  const containingRoot = findNearestCodeGraphRoot(path.dirname(lexicalRoot ?? start));
  if (containingRoot && lexicalRoot && path.relative(realDirectory(lexicalRoot), lexicalRoot) !== '' &&
    escapesRoot(path.relative(realDirectory(containingRoot), realStart))) {
    throw new Error('Registration directory resolves outside its containing workspace');
  }
  const relative = path.relative(workspaceRoot, realStart);
  if (escapesRoot(relative) || (!lexicalRoot && escapesRoot(path.relative(realDirectory(path.dirname(start)), realStart)))) {
    throw new Error('Registration directory resolves outside its containing workspace');
  }
  const directory = relative.split(path.sep).join('/') || '.';
  if (directory.split('/').some((part) => part === '.git' || isCodeGraphDataDir(part)) ||
    /[\\*?\[\]{}]/.test(directory) || directory.trim() !== directory) {
    throw new Error(`Invalid directory for workspace registration: ${directory}`);
  }
  const unsafe = unsafeConfiguredIndexRootReason(workspaceRoot);
  if (unsafe) throw new Error(`Refusing workspace registration: ${workspaceRoot} looks like ${unsafe}.`);
  return { workspaceRoot, directory };
}

interface DirectoryIdentity {
  readonly path: string;
  readonly dev: bigint;
  readonly ino: bigint;
}

function directoryIdentity(dir: string): DirectoryIdentity | undefined {
  const stat = fs.statSync(dir, { bigint: true, throwIfNoEntry: false });
  return stat?.isDirectory() ? { path: fs.realpathSync.native(dir), dev: stat.dev, ino: stat.ino } : undefined;
}

function sameDirectory(left: DirectoryIdentity | undefined, right: DirectoryIdentity | undefined): boolean {
  return left?.path === right?.path && left?.dev === right?.dev && left?.ino === right?.ino;
}

function changedScope(): Error {
  return new Error('The directory or its containing workspace changed during registration; retry.');
}

/** Register an existing directory against its nearest workspace, not a nested DB. */
export async function registerWorkspace(startPath: string, options: WorkspaceRegistrationOptions = {}): Promise<WorkspaceRegistrationResult> {
  // Bind the checked selection before importing the writer can yield.
  const request = workspaceRegistrationRequest(startPath, options);
  const { CodeGraph } = await import('./index');
  return CodeGraph.registerWorkspaceDirectory(request);
}

function workspaceRegistrationRequest(startPath: string, options: WorkspaceRegistrationOptions): WorkspaceRegistrationRequest {
  if (!startPath.trim()) throw new Error('Expected an existing directory for workspace registration');
  const start = path.resolve(startPath);
  const target = targetDirectory(start);
  const { workspaceRoot, directory } = target;
  if (options.expectedWorkspaceRoot !== undefined && workspaceRoot !== options.expectedWorkspaceRoot) throw changedScope();
  const selected = path.resolve(workspaceRoot, directory);
  const workspaceIdentity = directoryIdentity(workspaceRoot);
  const selectedIdentity = directoryIdentity(selected);
  if (workspaceIdentity?.path !== workspaceRoot || selectedIdentity?.path !== selected) throw changedScope();
  const marker = getCodeGraphDir(workspaceRoot);
  let dataIdentity = directoryIdentity(marker);
  const validateDatabaseLeaf = () => {
    if (dataIdentity) assertRegularDatabaseFile(path.join(dataIdentity.path, DATABASE_FILENAME), true);
  };
  validateDatabaseLeaf();
  const validate = () => {
    const current = targetDirectory(start);
    if (current.workspaceRoot !== workspaceRoot || current.directory !== directory ||
      !sameDirectory(workspaceIdentity, directoryIdentity(workspaceRoot)) ||
      !sameDirectory(selectedIdentity, directoryIdentity(selected)) ||
      getCodeGraphDir(workspaceRoot) !== marker || !sameDirectory(dataIdentity, directoryIdentity(marker))) {
      throw changedScope();
    }
    validateDatabaseLeaf();
  };
  const ensureDataDirectory = () => {
    if (!dataIdentity) {
      validate();
      // Only adopt a marker this request created, not one that appeared while it waited.
      fs.mkdirSync(marker);
      dataIdentity = directoryIdentity(marker);
      if (dataIdentity?.path !== marker) throw changedScope();
      validate();
    }
    return dataIdentity.path;
  };
  return { ...target, options, validate, ensureDataDirectory };
}

export const REGISTRATION_STATE_KEY = 'workspace_registration';
export const INDEXED_SCOPE_KEY = 'indexed_scope_config';

/** Use the last known frameworks without detecting again over unrelated old source. */
export async function createRegistrationResolver(root: string, queries: QueryBuilder, frameworks: readonly string[]) {
  const { ReferenceResolver } = await import('./resolution');
  const resolver = new ReferenceResolver(root, queries);
  resolver.initialize(frameworks);
  return resolver;
}

interface RegistrationState {
  readonly directory: string;
  readonly scope: string;
  readonly omitted: readonly string[];
  readonly canPromote: boolean;
  readonly pending: boolean;
}

function registrationState(raw: string | null): RegistrationState | null {
  if (!raw) return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== 'object' || !('directory' in value) || typeof value.directory !== 'string' ||
      !('scope' in value) || typeof value.scope !== 'string' || !('omitted' in value) || !Array.isArray(value.omitted) ||
      !value.omitted.every((dir: unknown) => typeof dir === 'string') || !('canPromote' in value) ||
      typeof value.canPromote !== 'boolean' || !('pending' in value) || typeof value.pending !== 'boolean') return null;
    return { directory: value.directory, scope: value.scope, omitted: value.omitted, canPromote: value.canPromote, pending: value.pending };
  } catch {
    return null;
  }
}

const covers = (parent: string, child: string): boolean => parent === '.' || parent === child || child.startsWith(parent + '/');

export interface WorkspaceRegistrationScan extends RegistrationScan {
  readonly added: boolean;
  readonly finish: (result: SyncResult) => void;
}

/** Called under the same writer lock as extraction and linking. */
export function prepareWorkspaceRegistration({ request, queries, scopeFingerprint, indexHealthy }: {
  readonly request: WorkspaceRegistrationRequest;
  readonly queries: QueryBuilder;
  readonly scopeFingerprint: (directories?: readonly string[]) => string;
  readonly indexHealthy: boolean;
}): WorkspaceRegistrationScan | null {
  const { workspaceRoot, directory, validate } = request;
  validate();
  let prior = loadScanDirectories(workspaceRoot);
  let effective = prior;
  let before = scopeFingerprint(prior);
  const state = registrationState(queries.getMetadata(REGISTRATION_STATE_KEY));
  const covered = prior.some((dir) => covers(dir, directory));
  const retry = covered && state?.directory === directory && state.pending;
  const indexed = queries.getMetadata(INDEXED_SCOPE_KEY);
  if (covered && !retry && (indexHealthy && indexed === before ||
    state && !state.pending && state.scope === before && covers(state.directory, directory))) return null;

  let added = false;
  if (!covered) {
    const edited = editWorkspaceConfig(workspaceRoot, (current) => {
      validate();
      prior = current.directories ?? ['.'];
      before = scopeFingerprint(prior);
      added = !prior.some((dir) => covers(dir, directory));
      return added ? { directories: [...prior, directory] } : null;
    });
    effective = edited.directories ?? ['.'];
  }
  const scope = scopeFingerprint(effective);
  if (scopeFingerprint() !== scope) throw new Error('Workspace indexing settings changed during registration.');
  const sameRetry = retry && state.scope === scope;
  const trustedPrior = indexHealthy && indexed === before && scopeFingerprint(prior) === before;
  const priorChildren = added ? prior.filter((dir) => covers(directory, dir)) : [];
  const canPromote = added ? trustedPrior : indexHealthy && sameRetry && state.canPromote;
  // Configured directories alone do not establish that their sources made it
  // into the index. An unverified child may be new or only partly linked.
  const omitted = !canPromote ? [] : added ? priorChildren : sameRetry ? state.omitted : [];
  const retrySources = !added || (!trustedPrior && priorChildren.length > 0);
  const attempt: RegistrationState = { directory, scope, omitted, canPromote, pending: true };
  queries.setMetadata(REGISTRATION_STATE_KEY, JSON.stringify(attempt));
  // Until linking succeeds a partially applied addition is not a current
  // workspace scope, even if another editor restores the old directories.
  queries.setMetadata(INDEXED_SCOPE_KEY, '');
  return { workspaceRoot, directory, omitted, retry: retrySources, added, finish: (result) => {
    validate();
    const failures = result.failedFilePaths ?? [];
    if (failures.length) throw new Error(`Could not verify ${failures.length} path(s): ${failures.slice(0, 3).join(', ')}`);
    if (scopeFingerprint() !== scope) throw new Error('Workspace indexing settings changed during registration.');
    if (canPromote) queries.setMetadata(INDEXED_SCOPE_KEY, scope);
    queries.setMetadata(REGISTRATION_STATE_KEY, JSON.stringify({ ...attempt, pending: false }));
  } };
}
