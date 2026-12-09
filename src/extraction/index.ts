/**
 * Extraction Orchestrator
 *
 * Coordinates file scanning, parsing, and database storage.
 */

import { reportCurrentFile, reportCurrentDirectory } from '../progress-activity';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import * as crypto from 'crypto';
import { execFileSync, spawnSync, type ExecFileSyncOptionsWithStringEncoding } from 'child_process';
import {
  Language,
  FileRecord,
  ExtractionResult,
  ExtractionError,
  Edge,
  UnresolvedReference,
} from '../types';
import { QueryBuilder, NodeIdentity, type FileRecordWithBulkInputs } from '../db/queries';
import { extractFromSource } from './tree-sitter';
import { EXTRACTION_VERSION } from './extraction-version';
import { ParseWorkerPool, parseWindowSize, resolveParsePoolSize, resolveParseTimeoutMs } from './parse-pool';
import { readAheadInOrder } from './ordered-read-ahead';
import { StoreWriter, finalizeStoreBundle } from './store-writer';
import { kernelRoutes, materializeKernelResult } from './kernel';
import { detectGeneratedFile } from './generated-detection';
import { detectLanguage, isSourceFile, isLanguageSupported, isFileLevelOnlyLanguage, isGrammarLoaded, initGrammars, loadGrammarsForLanguages, readGrammarWasmBytes, isMpegTransportStream, hasMpegTsExtension, MPEG_TS_SNIFF_BYTES, hasGrammarLoadFailure, shopifyThemeRoot } from './grammars';
import { loadExtensionOverrides, loadIncludeIgnoredPatterns, loadExcludePatterns, loadIncludePatterns, loadScanDirectories, matchesScanDirectories, getWorkspaceConfigPath, PROJECT_CONFIG_FILENAME } from '../project-config';
import { isCodeGraphDataDir } from '../directory';
import { logDebug, logWarn } from '../errors';
import { validatePathWithinRoot, normalizePath, isMissingPathError, escapesRoot } from '../utils';
import ignore, { Ignore } from 'ignore';
import { detectFrameworks, getFrameworkResolver } from '../resolution/frameworks';
import { declaredDependencies } from '../resolution/frameworks/package-deps';
import type { ResolutionContext } from '../resolution/types';
import { createYielder, type MaybeYield } from '../resolution/cooperative-yield';
import { resurrectRefFromDroppedEdge } from '../resolution/resurrect-ref';
import { createImportReader, reopenReferencesThroughRemovedFiles } from '../resolution/module-importers';
import { manifestEvidence, type ManifestEvidence } from '../resolution/workspace-packages';
import { MAX_SOURCE_FILE_SIZE_BYTES, oversizeStamp, readBoundedSource, readBoundedSourceSync, readRegularFileSync, type BoundedSource } from '../file-limits';
export { oversizeStamp };

/**
 * Number of files to read in parallel during indexing.
 * File reads are I/O-bound; batching overlaps I/O wait with CPU parse work.
 */
const FILE_IO_BATCH_SIZE = 10;

/**
 * How many files the `sync()` reconcile processes between cooperative yields to
 * the event loop. The reconcile runs two O(files) loops of synchronous `fs`
 * calls (existsSync for removals, statSync for adds/mods); on a very large repo
 * (~100k files) an un-yielded run wedges the main thread for minutes, which both
 * trips the liveness watchdog (it SIGKILLs a process whose loop stops turning)
 * and blocks the first MCP tool call behind the catch-up gate (issue #905).
 * Yielding every N files keeps the socket, the watchdog heartbeat, and any
 * concurrent read query responsive while the reconcile runs.
 */
const SYNC_RECONCILE_YIELD_INTERVAL = 1000;
const FILE_INVENTORY_PAGE_SIZE = 256;
const FULL_SYNC_STAT_CONCURRENCY = 8;

// PARSER_RESET_INTERVAL moved to parse-worker.ts (runs in worker thread)

/**
 * Maximum time (ms) to wait for a single file to parse in the worker thread.
 * If tree-sitter hangs or WASM runs out of memory, this prevents the entire
 * indexing run from freezing. The worker is restarted after a (hard) timeout.
 * Env-overridable via CODEGRAPH_PARSE_TIMEOUT_MS for slow storage (#1231).
 */
const PARSE_TIMEOUT_MS = resolveParseTimeoutMs(process.env.CODEGRAPH_PARSE_TIMEOUT_MS);

/**
 * Number of files to parse before recycling the worker thread.
 * WASM linear memory can grow but NEVER shrink (WebAssembly spec limitation).
 * The only way to reclaim tree-sitter's WASM heap is to destroy the entire
 * V8 isolate by terminating the worker thread and spawning a fresh one.
 * This interval balances memory usage against the cost of reloading grammars.
 */
const WORKER_RECYCLE_INTERVAL = 250;

/**
 * Progress callback for indexing operations
 */
export interface IndexProgress {
  phase: 'scanning' | 'parsing' | 'storing' | 'resolving' | 'linking'
    | 'rebuilding-indexes' | 'resolving-deferred' | 'publishing-links' | 'finalizing';
  current: number;
  /** Zero when the amount of work is not known. */
  total: number;
  currentFile?: string;
  /** Optional description of the current work within a phase. */
  detail?: string;
  /** Explicit phase completion; publication sets this after commit and post-commit backpressure. */
  completed?: boolean;
}

/**
 * Result of an indexing operation
 */
export interface IndexResult {
  success: boolean;
  filesIndexed: number;
  filesSkipped: number;
  filesErrored: number;
  /**
   * How many indexable files the scan discovered — the ground truth the
   * indexed/skipped/errored tallies must add up to. A shortfall means files
   * were silently dropped mid-pipeline (e.g. a killed worker under load) and
   * the index is PARTIAL; callers surface that rather than trusting the
   * counts. Only set by full-index runs (indexAll), not indexFiles/sync.
   */
  filesDiscovered?: number;
  /**
   * Files the scan saw but has no grammar for, tallied by extension. Only the
   * degenerate case needs it: a project of unsupported files otherwise looks
   * exactly like an empty one (0 files, state `complete`), so nothing tells the
   * user — or an agent — that there was code here CodeGraph could not read
   * (#1502). Counted during the scan's existing walk.
   */
  filesSkippedUnsupported?: number;
  /** The most common unsupported extensions, biggest first. */
  topUnsupportedExtensions?: { ext: string; count: number }[];
  nodesCreated: number;
  edgesCreated: number;
  errors: ExtractionError[];
  /**
   * Wall time in milliseconds. `CodeGraph.indexAll` reports the whole run —
   * scanning, parsing and storing, then resolving references and linking —
   * as it does the node and edge totals; the orchestrator's own result
   * covers only the files' extraction.
   */
  durationMs: number;
}

/** The languages whose modules pass bindings on with `export … from` (#2978). */
const RE_EXPORTING_LANGUAGES = new Set<string>(['typescript', 'tsx', 'javascript', 'jsx']);

/**
 * Files a resolution answer's receiver type can be read from (`typeFrom`):
 * python modules and stubs, and TS/JS modules, whose signatures type the
 * callbacks other files pass them.
 */
const TYPE_FROM_FILE = /\.(?:pyi?|[mc]?[jt]sx?)$/;

/**
 * Result of a sync operation
 */
export interface SyncResult {
  /** References attempted by the pending-reference recovery sweep, if run. */
  pendingRefsProcessed?: number;
  /** Pending references successfully resolved by the recovery sweep. */
  pendingRefsResolved?: number;
  /** Pending references the recovery sweep could not resolve. */
  pendingRefsUnresolved?: number;
  filesChecked: number;
  filesAdded: number;
  filesModified: number;
  filesRemoved: number;
  nodesUpdated: number;
  /**
   * Wall time in milliseconds. `CodeGraph.sync` reports the whole sync,
   * resolution and linking included; the orchestrator's own result covers
   * only reconciling and re-extracting the files.
   */
  durationMs: number;
  changedFilePaths?: string[];
  /**
   * The part of `changedFilePaths` that had nothing indexed before this sync:
   * new files, and tracked ones that had no nodes (over the size limit, or a
   * parse failure) and now do. The latter are still counted as modified.
   */
  addedFilePaths?: string[];
  /** Paths not absorbed because reading or extraction failed; retain for status/retry. */
  failedFilePaths?: string[];
  /**
   * Subtrees whose enumeration failed during this sync. Coverage is incomplete
   * even when no tracked file failed: an unseen subtree may hide new source.
   * Strict verification must surface these instead of certifying a full scan.
   */
  failedDiscoveryPaths?: string[];
  /**
   * Symbol names whose set of definitions this sync CHANGED — names the synced
   * files gained or lost, as the symmetric difference of their `file\0name`
   * definition pairs before and after the store phase (per file, so a name
   * moving between two changed files does not cancel itself out).
   * Resolution picks among all same-named definitions project-wide,
   * so these are exactly the names whose already-resolved edges — in files this
   * sync never touched — may now bind elsewhere and must be re-resolved for the
   * index to stay convergent with a full rebuild (CG-33).
   *
   * A body-only edit leaves this empty, which is the common case and costs
   * nothing downstream.
   */
  definitionDelta?: string[];
  /**
   * Modified ES modules whose `export … from` statements changed: a re-export
   * that points at another module now (`export { foo } from './a'` →
   * `'./b'`), one taken away or added, or a clause that passes other names on.
   * Their importers' bindings through them must be re-resolved: nothing those
   * files declare changed, and the importers never did (#2978). An edit to a
   * plain `import` leaves this empty.
   */
  reExportsChangedFilePaths?: string[];
  /** Tracked files this sync found gone and deleted from the index. */
  removedFilePaths?: string[];
  /**
   * The frameworks extraction detected, when this sync had to detect them
   * again because what detection read had changed (#2516). Absent when the
   * cached detection still held.
   */
  detectedFrameworks?: string[];
}

/**
 * Calculate SHA256 hash of file contents
 */
export function hashContent(content: string): string {
  return crypto.createHash('sha256').update(content).digest('hex');
}


/**
 * What change detection hashes for a file: its text when it is under the size
 * limit, the size stamp when it is over — an oversize file is never decoded.
 * `null` when the bytes show a `.ts` file is an MPEG transport stream, not
 * TypeScript (#1910): decided from the bytes already read, so it costs no I/O
 * and runs only for a file that is new or changed — never once per `.ts` file
 * at discovery, which on a slow disk is a random read per file per scan.
 */
function sourceOrStamp(fullPath: string, { stats, bytes }: BoundedSource): string | null {
  if (bytes === null) return oversizeStamp(stats.size);
  return isMpegTsBytes(fullPath, bytes) ? null : bytes.toString('utf8');
}

function readSourceOrStamp(fullPath: string): string | null {
  return sourceOrStamp(fullPath, readBoundedSourceSync(fullPath));
}

function sameSourceStat(before: fs.Stats, after: fs.Stats): boolean {
  return before.size === after.size && before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs &&
    before.dev === after.dev && before.ino === after.ino && before.mode === after.mode;
}

function stableTouch(previous: FileRecord, observed: fs.Stats, { stats, bytes }: BoundedSource): boolean {
  // The ending descriptor stat must describe what reconciliation saw, not a
  // later edit or replacement. A size-only stamp is not evidence of equal bytes.
  return bytes !== null && bytes.length === stats.size && stats.size === previous.size &&
    sameSourceStat(observed, stats) && previous.modifiedAt !== stats.mtimeMs;
}

interface SourceContent {
  readonly content: string;
  readonly stats: fs.Stats;
  readonly contentHash?: string;
}

interface SyncSourceSnapshot extends SourceContent {
  readonly contentHash: string;
}

interface SyncPreparedParse {
  readonly language: Language;
  readonly frameworkNames: readonly string[];
  readonly result: ExtractionResult;
}

// A large checkout still classifies every path before changing the graph.
// Limit how much decoded source can live across that boundary.
const SYNC_SOURCE_CACHE_BYTES = 8 * MAX_SOURCE_FILE_SIZE_BYTES;
const SYNC_SOURCE_ENTRY_BYTES = 512;

function needsZeroNodeRepair(file: FileRecord): boolean {
  // Error rows are deliberate skips (#1557), not the wiped, error-free
  // rows (#1541) that would otherwise pass the size/mtime and hash checks.
  return file.nodeCount === 0 && !isFileLevelOnlyLanguage(file.language) && !file.errors?.length;
}

function isRetryableParseError(error: ExtractionError): boolean {
  return error.code === 'parse_error' && (error.message.includes('Worker exited') ||
    error.message.includes('memory access out of bounds') || error.message.includes('timed out'));
}

function blocksInterruptedRecovery(error: ExtractionError): boolean {
  return error.severity === 'error' && error.code !== 'unsupported_language';
}

type SyncPathObservation =
  | { kind: 'file'; stat: fs.Stats }
  | { kind: 'absent' }
  | { kind: 'unknown'; error: unknown };

type TrackedPathCheck<Probe> =
  | { kind: 'wipe' | 'excluded' | 'uncovered' | 'skipped' }
  | { kind: 'probe'; listed: boolean; probe: Probe };

function syncPathFromStat(stat: fs.Stats): SyncPathObservation {
  return stat.isFile() ? { kind: 'file', stat } : { kind: 'absent' };
}

function syncPathStatError(error: unknown): SyncPathObservation {
  return isMissingPathError(error) ? { kind: 'absent' } : { kind: 'unknown', error };
}

function observeSyncPath(fullPath: string): SyncPathObservation {
  try {
    return syncPathFromStat(fs.statSync(fullPath));
  } catch (error) {
    return syncPathStatError(error);
  }
}

async function observeSyncPathAsync(fullPath: string): Promise<SyncPathObservation> {
  try {
    return syncPathFromStat(await fsp.stat(fullPath));
  } catch (error) {
    return syncPathStatError(error);
  }
}

/** Local identity for one sync, not a persistent mount fingerprint. */
function syncRootIdentity(rootDir: string): string {
  let stat: fs.BigIntStats;
  try {
    stat = fs.statSync(rootDir, { bigint: true });
  } catch (error) {
    throw new Error('Cannot verify the source root during sync', { cause: error });
  }
  if (!stat.isDirectory()) throw new Error('The source root is not a directory');
  return `${stat.dev}:${stat.ino}`;
}

/** An observed discovery error at a logical project path, not proof of absence. */
type DiscoveryFailure = { readonly relativePath: string; readonly error: unknown };
type OnDiscoveryFailure = (failure: DiscoveryFailure) => void;

function discoveryFailureReporter(rootDir: string, onFailure?: OnDiscoveryFailure) {
  return (fullPath: string, error: unknown): void => {
    if (!onFailure || isMissingPathError(error)) return;
    const relativePath = normalizePath(path.relative(rootDir, fullPath)) || '.';
    if (!escapesRoot(relativePath)) onFailure({ relativePath, error });
  };
}

function pathCoveredBy(paths: ReadonlySet<string>, filePath: string): boolean {
  if (paths.size === 0) return false;
  if (paths.has('.') || paths.has(filePath)) return true;
  for (let slash = filePath.lastIndexOf('/'); slash > 0; slash = filePath.lastIndexOf('/', slash - 1)) {
    if (paths.has(filePath.slice(0, slash))) return true;
  }
  return false;
}

export interface RegistrationScan {
  readonly workspaceRoot: string;
  readonly directory: string;
  /** Previously enrolled roots that need no discovery or source verification. */
  readonly omitted: readonly string[];
  readonly retry: boolean;
}

/** Registration can walk ancestors; local sync opens only its chosen subtree. */
type DiscoveryScan = RegistrationScan & {
  readonly realRoot?: string;
  readonly indexedLanguage?: (filePath: string) => Language | undefined;
  readonly skippedSymlinks?: Set<string>;
};

function localTargetPath(file: string, scan: DiscoveryScan, isDirectory = false): string | null {
  const real = fs.realpathSync(file);
  const physical = normalizePath(path.relative(scan.realRoot ?? scan.workspaceRoot, real));
  const logical = normalizePath(path.relative(scan.workspaceRoot, file));
  if (!escapesRoot(physical) && (inRegistrationScan(physical, scan, false) ||
      (isDirectory && (physical === scan.directory || (logical === physical && inRegistrationScan(physical, scan, true)))))) return real;
  // An out-of-scope target is intentional non-coverage, not a failed read
  // or evidence that a previously indexed alias (or its children) is gone.
  scan.skippedSymlinks?.add(logical);
  return null;
}

/** A theme's marker can be in a sibling of the selected templates directory. */
function localShopifyJson(filePath: string, scan: DiscoveryScan): boolean {
  const themeFolders = /^(templates|sections)$/i;
  if (!/(^|\/)(templates|sections)\/.+\.json$/i.test(filePath)) return false;
  let outsideEvidence = false;
  const theme = shopifyThemeRoot(filePath, (marker) => {
    if (!inRegistrationScan(marker, scan)) {
      outsideEvidence = true;
      return scan.indexedLanguage?.(marker) !== undefined;
    }
    try {
      return !!localTargetPath(path.join(scan.workspaceRoot, marker), scan);
    } catch (error) {
      logDebug('Local sync could not confirm a theme marker', { marker, error: String(error) });
      return false;
    }
  }, themeFolders);
  return theme !== undefined || (outsideEvidence && scan.indexedLanguage?.(filePath) === 'liquid');
}

function discoveredSourceFile(filePath: string, overrides: Record<string, Language>, rootDir: string, scan?: DiscoveryScan): boolean {
  if (!scan?.realRoot) return isSourceFile(filePath, overrides, rootDir);
  return isSourceFile(filePath, overrides) || localShopifyJson(filePath, scan);
}

/** Named components from the root to the selected directory, without enumerating parents. */
function localDirectories(directory: string): string[] {
  const components = directory.split('/');
  return components.map((_, index) => components.slice(0, index + 1).join('/'));
}

function inRegistrationScan(rel: string, scan: RegistrationScan, isDirectory = false): boolean {
  const clean = rel.replace(/\/$/, '');
  return matchesScanDirectories(clean, [scan.directory], isDirectory) &&
    !scan.omitted.some((dir) => clean === dir || clean.startsWith(dir + '/'));
}

function matchesSelection(rel: string, selected: readonly string[], scan?: RegistrationScan, isDirectory = false): boolean {
  return matchesScanDirectories(rel, selected, isDirectory) && (!scan || inRegistrationScan(rel, scan, isDirectory));
}

/** Do not let a narrow scan follow an alias into unrelated files. */
function registrationTargetAllowed(file: string, scan: DiscoveryScan, isDirectory: boolean): boolean {
  const rootDir = scan.workspaceRoot;
  try {
    if (scan.realRoot) return !!localTargetPath(file, scan, isDirectory);
    const real = fs.realpathSync(file);
    const rel = normalizePath(path.relative(rootDir, real));
    if (!escapesRoot(rel) && (path.relative(real, file) === '' ? inRegistrationScan(rel, scan, isDirectory) :
      rel === scan.directory || inRegistrationScan(rel, scan))) return true;
    throw new Error(`Path resolves outside the selected registration subtree: ${path.relative(rootDir, file)}`);
  } catch (error) {
    if (isMissingPathError(error)) return false;
    throw error;
  }
}

/**
 * What framework detection found at a path, to tell later whether it changed:
 * a file's size and modification time, a folder's sub-folders, or '-' when
 * nothing is there.
 */
function diskSignature(fullPath: string, isFolder = false): string {
  try {
    if (isFolder) {
      return fs.readdirSync(fullPath, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort()
        .join('/');
    }
    const stats = fs.statSync(fullPath, { throwIfNoEntry: false });
    return stats ? `${stats.size}:${stats.mtimeMs}` : '-';
  } catch {
    return '-';
  }
}

/** Whether these bytes, read from `filePath`, are a `.ts` MPEG transport stream (#1910). */
function isMpegTsBytes(filePath: string, bytes: Buffer): boolean {
  if (!hasMpegTsExtension(filePath) || !isMpegTransportStream(bytes.subarray(0, MPEG_TS_SNIFF_BYTES))) return false;
  logDebug('Skipping MPEG transport stream named .ts — not TypeScript', { filePath });
  return true;
}

/**
 * Directory names that are dependency, build, cache, or tooling output across the
 * languages/frameworks CodeGraph supports — curated from the canonical
 * github/gitignore templates. Excluded by default so the graph reflects your code,
 * not third-party noise, without requiring a `.gitignore` (issue #407). The
 * exclusion applies uniformly (git or not, tracked or not); the only opt-in is an
 * explicit `.gitignore` negation (e.g. `!vendor/`). First-party-prone or generic
 * names (`packages`, `lib`, `app`, `bin`, `src`, `deps`, `env`, `tmp`, `storage`,
 * `Library`) are deliberately NOT listed, to avoid ever hiding real source.
 *
 * Only dirs that actually contain *indexable source* (or are enormous) earn a slot
 * — IDE/state dirs like `.idea`/`.vs` are omitted because CodeGraph indexes only
 * recognized source extensions, so they produce no symbols regardless.
 */
const DEFAULT_IGNORE_DIRS: ReadonlySet<string> = new Set([
  // JS / TS — dependency directories
  'node_modules', 'bower_components', 'jspm_packages', 'web_modules',
  '.yarn', '.pnpm-store',
  // JS / TS — framework & bundler build / cache / deploy output
  '.next', '.nuxt', '.svelte-kit', '.turbo', '.vite', '.parcel-cache', '.angular',
  '.docusaurus', 'storybook-static', '.vinxi', '.nitro', 'out-tsc',
  '.vercel', '.netlify', '.wrangler',
  // Build output (common across ecosystems)
  'dist', 'build', 'out', '.output',
  // Test / coverage
  'coverage', '.nyc_output',
  // Python
  '__pycache__', '__pypackages__', '.venv', 'venv', '.pixi', '.pdm-build',
  '.mypy_cache', '.pytest_cache', '.ruff_cache', '.tox', '.nox', '.hypothesis',
  '.ipynb_checkpoints', '.eggs',
  // Rust / JVM (Maven, Gradle, Scala)
  'target', '.gradle',
  // .NET
  'obj',
  // Vendored deps (Go, PHP/Composer, Ruby/Bundler)
  'vendor',
  // Swift / iOS
  '.build', 'Pods', 'Carthage', 'DerivedData', '.swiftpm',
  // Dart / Flutter
  '.dart_tool', '.pub-cache',
  // Native (Android NDK, C/C++ deps)
  '.cxx', '.externalNativeBuild', 'vcpkg_installed',
  // Scala tooling
  '.bloop', '.metals',
  // Lua / Luau (LuaRocks)
  'lua_modules', '.luarocks',
  // Delphi / RAD Studio IDE backups (duplicate .pas source — would double-count)
  '__history', '__recovery',
  // Generic cache
  '.cache',
]);

/**
 * Android resource directory types. A `res/` tree holds ONLY non-code resources —
 * layouts, drawables, value bags (strings/colors/styles), menus, navigation
 * graphs — split into one typed subdirectory per kind, optionally density/locale/
 * version-qualified (`values-es`, `drawable-hdpi`, `layout-v21`, …). None of it
 * yields an extractable code symbol, yet on an Android app it DOMINATES the tree
 * (one report: 26k XML files = 97% of the project, 0 symbols), bloating the DB,
 * slowing indexing, and skewing both the file count and `codegraph_explore`
 * results (#1047). So these are excluded by default. The structure is
 * self-identifying — a non-Android project has no `res/layout/` etc., so it's
 * untouched — and the only XML that DOES produce symbols (MyBatis mappers) lives
 * under `src/main/resources/`, never `res/`, so nothing useful is dropped.
 * `res/raw/` is deliberately NOT here: it holds arbitrary bundled assets that can
 * be code-ish (a `.sql` schema, a `.js`), so we leave it indexed. Override any of
 * these with a `.gitignore` negation (e.g. `!res/values/`).
 */
const ANDROID_RES_TYPES: readonly string[] = [
  'anim', 'animator', 'color', 'drawable', 'font', 'layout',
  'menu', 'mipmap', 'navigation', 'transition', 'values', 'xml',
];

/**
 * `build` is also a legal JVM package segment: directories named `build` under
 * a conventional source root (any source set: main, test, androidTest, ...) are
 * packages, not module/build output (#1642).
 */
const JVM_BUILD_PACKAGE_DIRS: readonly string[] = [
  '**/src/*/java/**/build/',
  '**/src/*/kotlin/**/build/',
  '**/src/*/scala/**/build/',
];

/** Gitignore-style patterns for the `ignore` matcher: the dirs above plus a few globs. */
const DEFAULT_IGNORE_PATTERNS: string[] = [
  ...Array.from(DEFAULT_IGNORE_DIRS, (d) => `${d}/`),
  '*.egg-info/',     // Python packaging metadata
  'cmake-build-*/',  // CLion / CMake build trees
  'bazel-*/',        // Bazel output symlink trees
  // Android resource dirs at any depth, with their qualifier variants (#1047).
  ...ANDROID_RES_TYPES.map((t) => `**/res/${t}*/`),
  // Keep JVM packages named `build` (#1642). Unignore only the directory, not
  // its subtree: other defaults still apply.
  ...JVM_BUILD_PACKAGE_DIRS.map((d) => `!${d}`),
  // Walk a `build` folder below `src/` too: a project can keep a whole
  // feature or module there. Only its hand-written source files are indexed
  // — see buildOutputFolderUnderSrc. Other defaults still apply inside it.
  '!**/src/**/build/',
];

/**
 * Source files no compiler or bundler writes into a build folder: TypeScript
 * (with its module and ArkTS variants), JSX, and Vue, Svelte and Astro
 * components, whose builds emit JavaScript, declarations, CSS, HTML and
 * source maps instead; and Go, C# and Rust, whose toolchains write elsewhere
 * (Go's binaries, .NET's `bin/` and `obj/`, Cargo's `target/`). Python, C and
 * C++, PHP and Java are left out: setuptools and frozen apps copy `.py` into
 * `build/`, CMake generates C and C++ there, WordPress builds `build/*.php`.
 */
const HAND_WRITTEN_SOURCE = /\.(?:[mc]?ts|tsx|ets|jsx|vue|svelte|astro|go|cs|rs)$/i;
/** TypeScript declarations, which `tsc` writes beside its JavaScript. */
const DECLARATION_FILE = /\.d\.(?:[mc]?ts|ets)$/i;
/** Matches the JVM packages named `build`, whose whole subtree stays indexed. */
const jvmBuildPackages = ignore().add(JVM_BUILD_PACKAGE_DIRS);

/**
 * The `build` folder below a `src/` folder that file `rel` sits in, with a
 * trailing slash (`src/build/` for `src/build/legacy/page.tsx`), or null. A JVM
 * package named `build` (#1642) does not count.
 */
function srcBuildFolderOf(rel: string): string | null {
  if (!/(?:^|\/)build\//i.test(rel)) return null;
  const parts = rel.split('/');
  let inSrc = false;
  for (let i = 0; i < parts.length - 1; i++) {
    const part = parts[i]!.toLowerCase();
    if (part === 'src') {
      inSrc = true;
    } else if (part === 'build' && inSrc) {
      const folder = parts.slice(0, i + 1).join('/') + '/';
      return jvmBuildPackages.ignores(folder) ? null : folder;
    }
  }
  return null;
}

/**
 * When `rel` is a file in a `build` folder below `src/` that a build step could
 * have written, that folder (see {@link srcBuildFolderOf}); otherwise null.
 *
 * The folder itself is walked: projects keep real source there (luci-go
 * milo's whole `src/build/` feature, Go's `src/go/build`, a .NET solution's
 * `src/Build/` project). But an output tree built or copied into `src/` — a
 * nested CRA app's `build/`, a vendored pdf.js, a Laravel `public/build` —
 * holds JavaScript, CSS, HTML and maps, never {@link HAND_WRITTEN_SOURCE}, so
 * only those hand-written types are indexed from it. Paths
 * without an extension are left alone: they are directories (a watcher event
 * for a removed folder carries no trailing slash), never files a build writes.
 */
function buildOutputFolderUnderSrc(rel: string): string | null {
  const name = rel.slice(rel.lastIndexOf('/') + 1);
  if (!name.includes('.')) return null;
  if (HAND_WRITTEN_SOURCE.test(name) && !DECLARATION_FILE.test(name)) return null;
  return srcBuildFolderOf(rel);
}

/**
 * `ig` with {@link buildOutputFolderUnderSrc} applied on top of its patterns,
 * for every caller of the defaults alike. `projectRules` are the project's own
 * root ignore rules: a file they re-include by name, or whose folder they
 * re-include from the `build` folder down (`!src/build/`, the documented
 * opt-in), keeps every type, as it did before this rule.
 */
function excludeBuildOutputUnderSrc(ig: Ignore, projectRules: Ignore | null): Ignore {
  const ignoredByPatterns = ig.ignores.bind(ig);
  ig.ignores = (rel: string): boolean => {
    if (ignoredByPatterns(rel)) return true;
    const folder = buildOutputFolderUnderSrc(rel);
    if (folder === null) return false;
    if (!projectRules) return true;
    // The file, then each folder above it up to the `build` folder.
    for (let end = rel.length; end >= folder.length; end = rel.lastIndexOf('/', end - 2) + 1) {
      if (projectRules.test(rel.slice(0, end)).unignored) return false;
    }
    return true;
  };
  return ig;
}

/** True if `buf` decodes as strict UTF-8 (no invalid byte sequences). */
function isValidUtf8(buf: Buffer): boolean {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(buf);
    return true;
  } catch {
    return false;
  }
}

/**
 * Read a `.gitignore` and return patterns safe to hand to the `ignore` matcher —
 * never throwing, even when the file isn't real gitignore text. Two failure
 * modes, both seen in the wild (issue #682):
 *
 *  - The file isn't valid UTF-8 — e.g. transparently encrypted in place by
 *    corporate DLP / endpoint-security software, leaving a UTF-16 header plus
 *    ciphertext. None of it is meaningful patterns, so the whole file is skipped.
 *  - The file is text but a single line can't be compiled to a regex by the
 *    `ignore` library — `\\[` and friends throw "Unterminated character class".
 *    Crucially the throw is LAZY (at match time, not `.add()`), so it would
 *    otherwise escape mid-scan. That one pattern is dropped; the rest are kept.
 *
 * Either way a warning that NAMES the file is logged (the reporter couldn't tell
 * which `.gitignore` was at fault) and indexing continues instead of aborting.
 * Returns '' when there's nothing usable.
 */
function readGitignorePatterns(giPath: string, strict = false): string {
  let buf: Buffer;
  try {
    buf = readRegularFileSync(giPath);
  } catch (error) {
    if (strict && !isMissingPathError(error)) throw error;
    return ''; // unreadable (permissions / race), or no regular file — treat as absent
  }
  // A NUL byte never appears in real gitignore text, and a fatal UTF-8 decode
  // catches the rest. Such a file isn't ignore patterns at all.
  if (buf.includes(0) || !isValidUtf8(buf)) {
    if (strict) throw new Error(`Cannot verify invalid ignore rules in ${giPath}`);
    logWarn(
      'Ignoring a .gitignore that is not valid UTF-8 text — it may have been encrypted ' +
        'in place by endpoint-security software. Indexing continues without it.',
      { file: giPath },
    );
    return '';
  }
  const content = buf.toString('utf-8');
  // Fast path: one `.ignores()` call forces the library to compile EVERY rule,
  // so if it doesn't throw, the whole file is safe to use verbatim.
  try {
    ignore().add(content).ignores('.codegraph-probe');
    return content;
  } catch {
    // Fall through: a line is uncompilable — keep the good ones, drop the bad.
  }
  const kept: string[] = [];
  let dropped = 0;
  for (const line of content.split(/\r?\n/)) {
    try {
      ignore().add(line).ignores('.codegraph-probe');
      kept.push(line);
    } catch {
      dropped++;
    }
  }
  if (dropped > 0) {
    if (strict) throw new Error(`Cannot verify unparseable ignore rules in ${giPath}`);
    logWarn(
      `Skipped ${dropped} unparseable pattern(s) in a .gitignore; the rest are applied.`,
      { file: giPath },
    );
  }
  return kept.join('\n');
}

/**
 * Resolve the repository GIT_DIR for `repoRoot` (a `.git` directory, or the
 * target of a `.git` file pointer). Null when this isn't a git checkout.
 */
function resolveGitDir(repoRoot: string): string | null {
  const gitPath = path.join(repoRoot, '.git');
  let st: fs.Stats;
  try {
    st = fs.statSync(gitPath);
  } catch {
    return null;
  }
  if (st.isDirectory()) return gitPath;
  if (!st.isFile()) return null;
  try {
    const raw = fs.readFileSync(gitPath, 'utf8').match(/^gitdir:\s*(.+)$/m)?.[1]?.trim();
    if (!raw) return null;
    return path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(repoRoot, raw);
  } catch {
    return null;
  }
}

/**
 * The sparse checkout of the repository holding `dir`, as a stamp to compare
 * ({@link INDEXED_SPARSE_CHECKOUT_KEY}): a hash of its patterns and of the config
 * lines that switch them, since `git sparse-checkout disable` leaves the patterns
 * as they were. No git process, so this is safe on every `status`: a repository
 * that has never been sparse has no patterns file, and that failed read is the
 * whole cost and the answer, ''.
 */
function sparseCheckoutStamp(dir: string): string {
  let repoRoot = path.resolve(dir);
  while (!fs.existsSync(path.join(repoRoot, '.git'))) {
    const parent = path.dirname(repoRoot);
    if (parent === repoRoot) return '';
    repoRoot = parent;
  }
  const gitDir = resolveGitDir(repoRoot);
  if (!gitDir) return '';
  let patterns: string;
  try {
    patterns = readRegularFileSync(path.join(gitDir, 'info', 'sparse-checkout'), 'utf8');
  } catch {
    return '';
  }
  // Which of the two git writes depends on `extensions.worktreeConfig`, and a
  // linked worktree's git dir holds only its own `config.worktree`.
  const switches = ['config', 'config.worktree'].flatMap((name) => {
    try {
      return readRegularFileSync(path.join(gitDir, name), 'utf8').split('\n').filter((line) => /sparsecheckout/i.test(line));
    } catch {
      return [];
    }
  });
  return hashContent(`${patterns}\0${switches.join('\n')}`);
}

/** Expand a leading `~/` the way git does for `core.excludesFile`. */
function expandUserPath(p: string): string {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}

/**
 * Root-relative exclude patterns from git sources that are NOT the root
 * `.gitignore`: `.git/info/exclude` and `core.excludesFile`. Same semantics as
 * the root `.gitignore`, so they merge into {@link buildDefaultIgnore}. Without
 * these, the watcher / FS-walk scope silently diverged from
 * `git ls-files --exclude-standard` (#1728).
 */
function readGitExcludeExtraPatterns(rootDir: string): string {
  const chunks: string[] = [];
  const gitDir = resolveGitDir(rootDir);
  if (gitDir) {
    const excludePath = path.join(gitDir, 'info', 'exclude');
    if (fs.existsSync(excludePath)) {
      const patterns = readGitignorePatterns(excludePath);
      if (patterns) chunks.push(patterns);
    }
  }
  try {
    const configured = execFileSync(
      'git',
      ['-C', rootDir, 'config', '--get', 'core.excludesFile'],
      { encoding: 'utf8', timeout: 5_000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true },
    ).trim();
    if (configured) {
      const abs = expandUserPath(configured);
      if (fs.existsSync(abs)) {
        const patterns = readGitignorePatterns(abs);
        if (patterns) chunks.push(patterns);
      }
    }
  } catch {
    // No git, unset, or timeout — leave extras empty.
  }
  return chunks.join('\n');
}

/**
 * Directories `git ls-files -o -i --exclude-standard --directory` reports as
 * ignored-untracked, relative to `rootDir` (git prints paths relative to its
 * cwd, also when `rootDir` is a subfolder of the repo) and trailing-slashed.
 * Seeded into {@link ScopeIgnore} so nested `.gitignore` effects (and any
 * exclude-standard rule the flat matcher might miss) prune the watcher the
 * same way the indexer skips them (#1728). Each one is a path, not a pattern:
 * see {@link ScopeIgnore}.
 */
function listGitIgnoredDirectories(rootDir: string, sink?: string[], strict = false, directory?: string): string[] {
  try {
    const out = gitListing(
      ['ls-files', '-z', '-o', '-i', '--exclude-standard', '--directory'],
      {
        cwd: rootDir,
        encoding: 'utf8',
        timeout: 60_000,
        maxBuffer: 50 * 1024 * 1024,
        windowsHide: true,
      },
      strict, directory
    );
    const dirs: string[] = [];
    for (const raw of out.split('\0')) {
      // `./` is git's "this whole directory" for a root that is itself ignored
      // (#936); the root's own files stay in scope.
      if (isWholeCwdEntry(raw)) continue;
      const entry = normalizePath(raw);
      dirs.push(entry.endsWith('/') ? entry : `${entry}/`);
      // As git gave it: a folder with its trailing slash, a file without.
      sink?.push(entry);
    }
    return dirs;
  } catch (error) {
    if (strict) throw error;
    return [];
  }
}

/**
 * An `ignore` matcher seeded with the built-in defaults, merged with the project's
 * root .gitignore so a negation there (e.g. `!vendor/`) overrides a default, plus
 * git's other root-relative exclude files (`.git/info/exclude`, `core.excludesFile`)
 * so watcher / FS-walk scope matches `git ls-files --exclude-standard` (#1728).
 * Shared by both enumeration paths so behavior is identical with or without git —
 * and so the defaults apply to tracked files too (committing a dependency dir
 * doesn't make it project code; the explicit `.gitignore` negation is the only
 * opt-in).
 */
export function buildDefaultIgnore(rootDir: string, strict = false): Ignore {
  const ig = ignore().add(DEFAULT_IGNORE_PATTERNS);
  const projectRules = ignore();
  const rootGitignore = path.join(rootDir, '.gitignore');
  if (strict || fs.existsSync(rootGitignore)) {
    const patterns = readGitignorePatterns(rootGitignore, strict);
    ig.add(patterns);
    projectRules.add(patterns);
  }
  const extra = readGitExcludeExtraPatterns(rootDir);
  if (extra) {
    ig.add(extra);
    projectRules.add(extra);
  }
  return excludeBuildOutputUnderSrc(ig, projectRules);
}

/**
 * Defaults-only ignore matcher (no root `.gitignore` merged). Used wherever the
 * parent repo's own ignore rules must NOT apply — inside embedded child repos,
 * whose gitignore semantics their own `git ls-files` already enforced (#514).
 */
function defaultsOnlyIgnore(): Ignore {
  return excludeBuildOutputUnderSrc(ignore().add(DEFAULT_IGNORE_PATTERNS), null);
}

/**
 * Matcher for the project's `codegraph.json` `includeIgnored` patterns — the
 * explicit opt-in to index embedded git repos living inside gitignored
 * directories (#622, #699). Returns `null` when the project opted in nothing,
 * which is the zero-config DEFAULT: `.gitignore` is then fully respected and a
 * gitignored directory (even one holding nested repos) is never walked or
 * indexed (#970, #976). Built once per scan/sync/scope operation from the scan
 * root and threaded down — never global, so multi-project daemons stay isolated.
 */
function loadIncludeIgnoredMatcher(rootDir: string): Ignore | null {
  const patterns = loadIncludeIgnoredPatterns(rootDir);
  return patterns.length > 0 ? ignore().add(patterns) : null;
}

/**
 * Matcher for the project's `codegraph.json` `exclude` patterns — paths to keep
 * OUT of the index even when git-tracked, which `.gitignore` cannot do (#999).
 * The escape hatch for a committed vendor/theme/SDK directory. Returns `null`
 * when nothing is excluded (the zero-config default → no overhead). Matched
 * against project-root-relative paths, so it applies uniformly across the whole
 * workspace, including inside embedded repos (excluding `static/` means gone
 * everywhere). Built once per scan/sync/scope operation from the scan root.
 */
function loadExcludeMatcher(rootDir: string): Ignore | null {
  const patterns = loadExcludePatterns(rootDir);
  return patterns.length > 0 ? ignore().add(patterns) : null;
}

/**
 * Matcher for the project's `codegraph.json` `include` patterns — first-party
 * source to force INTO the index even when `.gitignore` drops it (the general
 * whitelist `includeIgnored` never was — that one only revives *embedded git
 * repos*). The case it exists for: a project under a second VCS (SVN/Perforce)
 * `.gitignore`s its own real source so it stays out of Git, yet we still want it
 * indexed. Returns `null` when nothing is force-included (the zero-config
 * default → no overhead, no extra walk). Built once per scan/sync/scope
 * operation from the scan root.
 */
function loadIncludeMatcher(rootDir: string): Ignore | null {
  const patterns = loadIncludePatterns(rootDir);
  return patterns.length > 0 ? ignore().add(patterns) : null;
}

/** Glob metacharacters that end the static (literal) prefix of an `include` pattern. */
const GLOB_META = /[*?[\]{}!]/;

/**
 * The static directory prefix of each `include` pattern — the literal leading
 * path up to the first glob segment — trailing-slashed, used to (a) walk only
 * the opted-in subtrees in `collectIncludedFiles` and (b) let `ScopeIgnore` keep
 * the watcher descending toward them. `Tools/` stays `Tools/`; a recursive
 * `Tools/**` glob yields `Tools/`; `src/local/file.ts` yields `src/local/` (the
 * file's dir); a pattern that starts with a glob (like a leading `**`) yields
 * `''`, meaning "no static root — walk the whole tree". Duplicates and roots
 * nested under a broader root are collapsed so each subtree is walked once.
 */
function includeStaticRoots(patterns: string[]): string[] {
  const roots = new Set<string>();
  for (const pattern of patterns) {
    let p = pattern.replace(/^\/+/, '');
    const trailingSlash = p.endsWith('/');
    if (trailingSlash) p = p.slice(0, -1);
    const segs = p.split('/').filter(Boolean);
    const lead: string[] = [];
    for (const s of segs) {
      if (GLOB_META.test(s)) break;
      lead.push(s);
    }
    const hadWildcard = lead.length < segs.length;
    // A wholly-literal pattern with no trailing slash names a file (or a dir we
    // can't tell apart) — drop its last segment so we walk the containing dir
    // and let the matcher pick the file. A trailing slash or a glob means the
    // remaining `lead` is already the directory to walk.
    if (!hadWildcard && !trailingSlash && lead.length > 0) lead.pop();
    if (lead.length === 0) {
      roots.clear();
      roots.add('');
      return ['']; // a top-level glob forces a whole-tree walk; nothing narrower matters
    }
    roots.add(lead.join('/') + '/');
  }
  // Collapse roots nested under a broader one (e.g. drop `a/b/` if `a/` is present).
  const all = [...roots];
  return all.filter((r) => !all.some((other) => other !== r && r.startsWith(other)));
}

/**
 * A folder's real path, for the include walk's cycle guard. The OS's realpath
 * is one call a folder, where the JS one stats every part of the path, which
 * made the walk the bulk of a `status` on a project that includes a large
 * ignored tree (#3086). Some volumes refuse the OS call where the JS one works
 * (a RAM disk, some `subst` and network drives answer EISDIR or the like), so
 * the JS one answers there; throws only when both do.
 */
function walkRealpath(dir: string): string {
  try {
    return fs.realpathSync.native(dir);
  } catch {
    return fs.realpathSync(dir);
  }
}

/**
 * Actively discover the source files an `include` whitelist forces in. `git
 * ls-files` never lists gitignored files, so a filtered filesystem walk of just
 * the opted-in subtrees (`includeStaticRoots`) is the only way to find them.
 * Returns project-root-relative, normalized source-file paths.
 *
 * A file is collected when it MATCHES `include`, is NOT hit by `exclude` (an
 * explicit exclude always wins), is a recognized source file, and does not live
 * under a built-in default-ignored dir (`node_modules`, `dist`, …), `.git`, or
 * CodeGraph's data dir — those are never resurfaced, mirroring `ScopeIgnore`.
 * `.gitignore` is deliberately NOT consulted: overriding it is the whole point.
 */
function collectIncludedFiles(
  rootDir: string,
  { include, exclude, roots, overrides }: {
    include: Ignore; exclude: Ignore | null; roots: string[]; overrides: Record<string, Language>;
  },
  selection?: { scan?: DiscoveryScan; onDiscoveryFailure?: OnDiscoveryFailure },
): Set<string> {
  const out = new Set<string>();
  const defaults = defaultsOnlyIgnore();
  const visited = new Set<string>();
  const selected = loadScanDirectories(rootDir);
  const { scan, onDiscoveryFailure } = selection ?? {};
  const reportFailure = discoveryFailureReporter(rootDir, onDiscoveryFailure);

  const consider = (abs: string, rel: string, isDir: boolean): void => {
    if (!matchesSelection(rel, selected, scan, isDir)) return;
    if (isDir) {
      if (defaults.ignores(rel + '/')) return; // never node_modules/dist/… via include
      // An explicit `exclude` always wins over `include`; prune the whole subtree
      // here so a large excluded dir (a committed frontend's own vendored deps,
      // build output, …) is never walked — the per-file guard below still catches
      // anything a directory pattern doesn't, so this is a pure efficiency win.
      if (exclude && exclude.ignores(rel + '/')) return;
      walk(abs);
    } else {
      if (defaults.ignores(rel)) return;
      if (!include.ignores(rel)) return;
      if (exclude && exclude.ignores(rel)) return;
      if (!discoveredSourceFile(rel, overrides, rootDir, scan)) return;
      out.add(rel);
    }
  };

  function walk(absDir: string): void {
    let realDir: string;
    try {
      if (scan && !registrationTargetAllowed(absDir, scan, true)) return;
      realDir = walkRealpath(absDir);
    } catch (error) {
      reportFailure(absDir, error);
      return;
    }
    if (visited.has(realDir)) return; // symlink-cycle guard
    visited.add(realDir);

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch (error) {
      reportFailure(absDir, error);
      return;
    }
    for (const entry of entries) {
      if (entry.name === '.git' || isCodeGraphDataDir(entry.name)) continue;
      const abs = path.join(absDir, entry.name);
      const rel = normalizePath(path.relative(rootDir, abs));
      if (!rel || escapesRoot(rel)) continue;
      if (entry.isSymbolicLink()) {
        if (!matchesSelection(rel, selected, scan, true)) continue;
        if (scan && (defaults.ignores(rel) || exclude?.ignores(rel)) &&
          (defaults.ignores(rel + '/') || exclude?.ignores(rel + '/'))) continue;
        try {
          if (scan && !registrationTargetAllowed(abs, scan, true)) continue;
          const st = fs.statSync(fs.realpathSync(abs));
          consider(abs, rel, st.isDirectory());
        } catch (error) {
          reportFailure(abs, error);
        }
        continue;
      }
      consider(abs, rel, entry.isDirectory());
    }
  }

  for (const root of roots) {
    if (!matchesSelection(root, selected, scan, true)) continue;
    const start = scan?.realRoot && !matchesScanDirectories(root, [scan.directory]) ? scan.directory : root;
    if (scan?.realRoot) {
      if (start && !localDirectories(start).some((part) => defaults.ignores(part + '/') || exclude?.ignores(part + '/'))) {
        walk(path.join(rootDir, start));
      }
    } else {
      walk(start === '' ? rootDir : path.join(rootDir, start));
    }
  }
  return out;
}

/**
 * The included source files (`codegraph.json` `include`) for a scan root, or an
 * empty set when nothing is force-included. Centralizes loading the matcher,
 * roots, exclude, and overrides so both enumeration paths (git and filesystem
 * walk) add the same files.
 */
function collectIncludedFilesForRoot(rootDir: string, onDiscoveryFailure?: OnDiscoveryFailure, scan?: DiscoveryScan): Set<string> {
  const include = loadIncludeMatcher(rootDir);
  if (!include) return new Set();
  const roots = includeStaticRoots(loadIncludePatterns(rootDir));
  return collectIncludedFiles(rootDir, {
    include, roots, exclude: loadExcludeMatcher(rootDir), overrides: loadExtensionOverrides(rootDir),
  }, { onDiscoveryFailure, scan });
}

/**
 * `git ls-files --directory` collapses a wholly-untracked/ignored directory into
 * one entry — and when the command's own cwd is such a directory (the indexed
 * root is itself a git-ignored subdir of an enclosing repo), git emits the
 * literal `./` meaning "this entire directory". That sentinel is not a real
 * nested path: feeding it to the `ignore` matcher throws ("path should be a
 * `path.relative()`d string, but got "./""), which used to abort `buildScopeIgnore`
 * and so break the MCP daemon's watcher/auto-sync on connect; and joining it back
 * onto `repoDir` would just re-point at the cwd. Drop it wherever we consume
 * `--directory` output. (#936)
 */
function isWholeCwdEntry(entry: string): boolean {
  return entry === './' || entry === '.' || entry === '';
}

/**
 * List the gitignored DIRECTORIES of a repo (collapsed, trailing-slash form),
 * relative to `repoDir`. These are invisible to every other `git ls-files` /
 * `git status` mode — and in a multi-repo workspace they are exactly where the
 * nested project repos live (a super-repo `.gitignore`s its child repos to keep
 * `git status` quiet; that does not make them third-party code). (#514)
 */
function listIgnoredDirs(repoDir: string, strict = false, directory?: string): string[] {
  try {
    const out = gitListing(
      ['ls-files', '-z', '-o', '-i', '--exclude-standard', '--directory'],
      { cwd: repoDir, encoding: 'utf-8', timeout: 30000, maxBuffer: 50 * 1024 * 1024, windowsHide: true },
      strict, directory
    );
    return out.split('\0').filter((e) => e.endsWith('/') && !isWholeCwdEntry(e));
  } catch (error) {
    if (strict) throw error;
    return [];
  }
}

/** Max directory depth searched below an ignored dir for nested `.git` roots. */
const EMBEDDED_REPO_SEARCH_DEPTH = 4;
/** Max directories examined per search — a huge ignored data dir must never stall a scan/sync. */
const EMBEDDED_REPO_SEARCH_ENTRIES = 2000;

/**
 * Classify a directory's `.git` entry for embedded-repo discovery.
 *
 * - A `.git` **directory** is an embedded clone — distinct first-party code a
 *   super-repo merely hides from git; index it (#193, #514).
 * - A `.git` **file** is a pointer (`gitdir: …`). A git **worktree** points into
 *   the host repo's own `.git/worktrees/<name>`, so it is a second working view
 *   of a repo CodeGraph already indexes — indexing it just duplicates the whole
 *   graph N times; skip it (#848). A **submodule worktree** points into
 *   `.git/modules/<module>/worktrees/<name>` — same duplication, so skip it too
 *   (#945). A **submodule** checkout points into `.git/modules/<module>` (no
 *   `worktrees/` segment) and is distinct code, so index it as before.
 *
 * Returns `'none'` when there is no `.git` entry here.
 */
function classifyGitDir(absDir: string, strict = false): 'embedded' | 'worktree' | 'none' {
  let st: fs.Stats;
  try {
    st = fs.statSync(path.join(absDir, '.git'));
  } catch (error) {
    if (strict && !isMissingPathError(error)) throw error;
    return 'none';
  }
  if (st.isDirectory()) return 'embedded';
  if (!st.isFile()) return 'none';
  return gitFileNamesWorktree(path.join(absDir, '.git'), strict) ? 'worktree' : 'embedded';
}

/**
 * Whether a `.git` FILE points at a worktree's gitdir (see classifyGitDir).
 * An unreadable pointer, or a `.git` that is no file, is no worktree: the
 * folder is indexed, as before.
 */
function gitFileNamesWorktree(gitFile: string, strict = false): boolean {
  try {
    const gitdir = readRegularFileSync(gitFile).toString('utf8').match(/^gitdir:\s*(.+)$/m)?.[1]?.trim();
    // A worktree's gitdir lives under some repo's `.git/worktrees/<name>` —
    // either the top-level repo's (`.git/worktrees/`) or, for a worktree of a
    // submodule, that submodule's gitdir (`.git/modules/<module>/worktrees/`).
    // The optional `modules/<module>` segment covers the submodule case (#945).
    // Match both separators so a Windows-style pointer is recognized too.
    return !!gitdir && /(^|[\\/])\.git[\\/](modules[\\/][^\\/]+[\\/])?worktrees[\\/]/.test(gitdir);
  } catch (error) {
    if (strict) throw error;
    return false;
  }
}

/** How long, at most, a folder seen NOT to be a linked worktree is taken to stay so (LinkedWorktreeProbe). */
const LINKED_WORKTREE_RECHECK_MS = 1000;
/** Folders a LinkedWorktreeProbe remembers before it starts over, whatever the time. */
const LINKED_WORKTREE_MEMO_ENTRIES = 50_000;

/**
 * Finds the linked git worktrees below the indexed root for the two readers
 * that judge ONE path at a time, the watcher and a scoped sync (#3495).
 *
 * A full scan needs none of this. git never lists the files of a nested
 * worktree, and the filesystem walk meets the worktree's `.git` on its way
 * down. A path handed over on its own has no such context: an edit inside a
 * worktree reached the index through the watcher even in a git repo, as
 * duplicate code until the next full sync took it out again.
 *
 * The worktrees are not listed up front. One made while the daemon runs must
 * be skipped from its first event, and finding them all means a walk of the
 * whole tree. Each folder above the path is asked instead: one `stat` of its
 * `.git`, nearly always of a name that is not there. A folder seen not to be
 * one is not asked again until the memo is dropped, which happens once it is
 * {@link LINKED_WORKTREE_RECHECK_MS} old, so a checkout's burst of events and
 * the watcher's walk of the tree ask each folder once. A worktree is never
 * remembered: once its `.git` is gone, or points elsewhere, its files are in
 * scope again at the next event.
 *
 * The root is never asked about. CodeGraph run inside a worktree indexes it.
 */
class LinkedWorktreeProbe {
  /** Root-relative folders (no trailing slash) seen not to be a linked worktree since `since`. */
  private clear = new Set<string>();
  /** When the memo was started, on the monotonic clock. */
  private since = 0;

  constructor(private readonly rootDir: string) {}

  /** True when `rel` lies inside a linked worktree below the root, or is one (written with its trailing slash). */
  covers(rel: string): boolean {
    for (let slash = rel.indexOf('/'); slash !== -1; slash = rel.indexOf('/', slash + 1)) {
      if (this.isLinkedWorktree(rel.slice(0, slash))) return true;
    }
    return false;
  }

  /** Ask every folder again. A scoped sync starts from what is on disk now. */
  forget(): void {
    this.clear.clear();
  }

  private isLinkedWorktree(dir: string): boolean {
    const now = performance.now();
    if (now - this.since >= LINKED_WORKTREE_RECHECK_MS || this.clear.size >= LINKED_WORKTREE_MEMO_ENTRIES) {
      this.clear.clear();
      this.since = now;
    } else if (this.clear.has(dir)) {
      return false;
    }
    const gitFile = path.join(this.rootDir, dir, '.git');
    let st: fs.Stats | undefined;
    try {
      st = fs.statSync(gitFile, { throwIfNoEntry: false });
    } catch {
      st = undefined; // unreadable: not a worktree we can name
    }
    if (st?.isFile() && gitFileNamesWorktree(gitFile)) return true;
    this.clear.add(dir);
    return false;
  }
}

/**
 * Find git repositories nested under `absDir` (inclusive), shallow bounded BFS.
 * Stops descending at each repo root found — contents belong to that repo's own
 * enumeration. Skips default-ignored dirs (`node_modules` can contain `.git`
 * from npm git-dependencies — that never makes it project code) and CodeGraph
 * data dirs. Depth- and entry-capped so a huge ignored tree can't stall the scan.
 */
function findNestedGitRepos(absDir: string, relPrefix: string, canVisit?: (rel: string) => boolean, strict = false): string[] {
  const found: string[] = [];
  const defaults = defaultsOnlyIgnore();
  const queue: Array<{ abs: string; rel: string; depth: number }> = [
    { abs: absDir, rel: relPrefix, depth: 0 },
  ];
  let examined = 0;
  while (queue.length > 0) {
    const { abs, rel, depth } = queue.shift()!;
    if (canVisit && !canVisit(rel)) continue;
    if (++examined > EMBEDDED_REPO_SEARCH_ENTRIES) {
      if (strict) throw new Error(`Embedded repository discovery reached its entry limit under ${relPrefix}`);
      logDebug('Embedded-repo search entry cap hit — deeper repos (if any) not discovered', { under: relPrefix });
      break;
    }
    const cls = classifyGitDir(abs, strict);
    if (cls === 'worktree') {
      continue; // a git worktree duplicates an already-indexed repo (#848) — skip
    }
    if (cls === 'embedded') {
      found.push(rel);
      continue; // its own git handles everything below
    }
    if (!strict && depth >= EMBEDDED_REPO_SEARCH_DEPTH) continue;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(abs, { withFileTypes: true });
    } catch (error) {
      if (strict && !isMissingPathError(error)) throw error;
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name === '.git' || isCodeGraphDataDir(entry.name)) continue;
      const childRel = rel + entry.name + '/';
      if (defaults.ignores(childRel)) continue;
      queue.push({ abs: path.join(abs, entry.name), rel: childRel, depth: depth + 1 });
    }
  }
  return found;
}

/**
 * Workspace-scope ignore matcher. Ordinary paths get the root's matcher
 * (built-in defaults + root `.gitignore` + `.git/info/exclude` +
 * `core.excludesFile`, plus directories `git ls-files --exclude-standard`
 * reports as ignored); paths inside an EMBEDDED repo get that repo's own
 * matcher — the parent's `.gitignore` hides a child repo from git, not from
 * the index (#514). A directory path (trailing slash) that is an ANCESTOR of
 * an embedded root is never ignored, so directory-pruning callers (the Linux
 * per-directory watcher) still descend to reach the embedded repos.
 *
 * Shared by the indexer (scoped sync / skip checks) and the watcher so their
 * scope cannot diverge from each other or from `git ls-files --exclude-standard`
 * (#1728).
 */

/**
 * The grammars to preload for a file set.
 *
 * Path-only detection calls every `.h` file C, but parse-time detection reads
 * the source and can reclassify it as C++ or Objective-C (`detectLanguage`
 * with a `source` argument). Workers only ever get the grammars named here, so
 * a header that turns out to be Objective-C in a project with no `.m` file
 * found no parser and failed with `Failed to get parser for language: objc`
 * (#1628). C++ was already covered; Objective-C was not.
 */
export function preloadLanguagesForFiles(
  files: string[],
  overrides?: Record<string, Language>,
  rootDir?: string
): Language[] {
  const languages = [...new Set(files.map((f) => detectLanguage(f, undefined, overrides, rootDir)))];
  // A Flow-typed `.js` is read with the TSX grammar (see detectLanguage).
  if ((languages.includes('javascript') || languages.includes('jsx')) && !languages.includes('tsx')) languages.push('tsx');
  if (languages.includes('c')) {
    for (const ambiguous of ['cpp', 'objc'] as const) {
      if (!languages.includes(ambiguous)) languages.push(ambiguous);
    }
  }
  // An Objective-C++ file's C++ is read with the C++ grammar (objcpp-extractor.ts).
  if (!languages.includes('cpp') && files.some((f) => f.toLowerCase().endsWith('.mm'))) languages.push('cpp');
  // An `.inc` path-detects as PHP but may read as Pascal (#2279) — unless
  // codegraph.json maps `.inc` explicitly, which detectLanguage never overrides.
  if (
    !languages.includes('pascal') &&
    !(overrides && overrides['.inc']) &&
    files.some((f) => f.toLowerCase().endsWith('.inc'))
  ) {
    languages.push('pascal');
  }
  return languages;
}

export class ScopeIgnore {
  private embedded: Array<{ root: string; matcher: Ignore }>;
  private defaults: Ignore = defaultsOnlyIgnore();
  constructor(
    private rootMatcher: Ignore,
    embedded: Array<{ root: string; matcher: Ignore }>,
    /**
     * Project `codegraph.json` `exclude` patterns (#999), matched against the
     * full root-relative path. Wins over everything else — an explicit user
     * exclude applies even to tracked files and even inside embedded repos.
     */
    private exclude: Ignore | null = null,
    /**
     * Project `codegraph.json` `include` patterns — first-party source forced
     * INTO the index despite `.gitignore`. When a path matches, it is NOT
     * ignored (so the watcher watches it), overriding `.gitignore`/`rootMatcher`
     * — but never `exclude` (checked first) and never a built-in default-ignored
     * dir. `includeRoots` are the static prefixes so a gitignored ANCESTOR
     * directory of an included subtree still isn't pruned by the directory
     * walker/watcher.
     */
    private include: Ignore | null = null,
    private includeRoots: string[] = [],
    /**
     * The directories `git ls-files --exclude-standard` reports as ignored
     * (see listGitIgnoredDirectories): root-relative, trailing-slashed paths.
     * Each names one directory and is matched as a literal path prefix, never
     * as a gitignore pattern. As a pattern, `src/` matched every `src/` below
     * the root too, hiding a whole Maven monorepo's sources (#2849), and a
     * folder named `[draft]` or `a[b` read as a glob (or did not compile).
     */
    private gitIgnoredDirs: ReadonlySet<string> = new Set(),
    /**
     * Set for the matchers that judge one path at a time (the watcher, a
     * scoped sync): asks the folders above a path whether one of them is a
     * linked git worktree (#3495). Null for a full scan's matcher, whose file
     * list never holds a worktree's files in the first place.
     */
    private linkedWorktrees: LinkedWorktreeProbe | null = null,
    /** Explicit workspace directory allowlist; applies before every include. */
    private scanDirectories: string[] = ['.'],
  ) {
    // Longest root first so paths in nested embedded repos hit the innermost matcher.
    this.embedded = [...embedded].sort((a, b) => b.root.length - a.root.length);
  }

  /**
   * Look at the disk again for linked worktrees, instead of trusting what the
   * last second's calls saw. A scoped sync calls this before it judges its
   * paths: a worktree that has just taken a folder's place is seen at once.
   */
  recheckLinkedWorktrees(): void {
    this.linkedWorktrees?.forget();
  }

  /** True when `rel` is one of {@link gitIgnoredDirs} or lies inside one. */
  private inGitIgnoredDir(rel: string): boolean {
    if (this.gitIgnoredDirs.size === 0) return false;
    for (let slash = rel.indexOf('/'); slash !== -1; slash = rel.indexOf('/', slash + 1)) {
      if (this.gitIgnoredDirs.has(rel.slice(0, slash + 1))) return true;
    }
    return false;
  }

  ignores(rel: string): boolean {
    if (!matchesScanDirectories(rel, this.scanDirectories, rel.endsWith('/'))) return true;
    // User `exclude` (#999) is checked first and against the full root-relative
    // path: it must drop git-TRACKED paths (which `.gitignore` can't) and apply
    // everywhere, including ancestors of embedded repos.
    if (this.exclude && this.exclude.ignores(rel)) return true;
    // User `include`: force first-party source in despite `.gitignore`. Never
    // resurfaces a built-in default-ignored dir (node_modules/dist/…), so an
    // include pattern can't accidentally pull in dependency/build trees.
    if (this.include && !this.defaults.ignores(rel)) {
      if (rel.endsWith('/')) {
        // A directory on (or leading to) an included subtree must stay walkable
        // so the watcher/walker descends to reach the forced-in files.
        if (this.includeRoots.some((r) => r.startsWith(rel) || rel.startsWith(r))) return false;
      } else if (this.include.ignores(rel)) {
        return false;
      }
    }
    // A linked worktree is asked about last, and only for a path every rule
    // leaves in scope: the rules cost no file call, so the churn under
    // `node_modules` or a build folder never reaches the disk. `exclude` and
    // `include` above are the user's own word and win over it.
    return this.ignoredByRules(rel) || (this.linkedWorktrees !== null && this.linkedWorktrees.covers(rel));
  }

  /** The embedded repos' own rules, then the root's: everything `ignores` decides without touching the disk. */
  private ignoredByRules(rel: string): boolean {
    for (const { root, matcher } of this.embedded) {
      if (rel.startsWith(root)) {
        const inner = rel.slice(root.length);
        if (inner === '') return false;
        // Built-in defaults apply to the FULL path uniformly (#407) — an
        // embedded repo inside node_modules (an npm git-dependency) must stay
        // excluded even though its own rules wouldn't ignore its files.
        return this.defaults.ignores(rel) || matcher.ignores(inner);
      }
    }
    // Never prune a directory that leads to an embedded repo.
    if (rel.endsWith('/') && this.embedded.some(({ root }) => root.startsWith(rel))) {
      return false;
    }
    return this.rootMatcher.ignores(rel) || this.inGitIgnoredDir(rel);
  }
}

/**
 * Build the workspace-scope matcher. When the caller already knows the
 * embedded roots (the scanner discovers them during collection), pass them to
 * skip rediscovery; otherwise they're discovered here (the watcher path).
 *
 * A matcher built without them judges single paths, so it also leaves out
 * whatever lies inside a linked git worktree below the root (#3495, see
 * LinkedWorktreeProbe). The scanner's needs no such check and makes no file
 * call per path.
 */
export function buildScopeIgnore(rootDir: string, embeddedRoots?: Iterable<string>, ignoredEntries?: string[], strict = false, directory?: string | null): ScopeIgnore {
  const selected = loadScanDirectories(rootDir);
  const roots = embeddedRoots ? [...embeddedRoots] : discoverEmbeddedRepoRoots(rootDir);
  const include = loadIncludeMatcher(rootDir);
  // The root matcher has defaults + root `.gitignore` + info/exclude +
  // core.excludesFile. The ignored-untracked directories git reports join
  // them, so nested `.gitignore` effects prune the watcher identically to the
  // indexer (#1728) — as literal paths, not patterns (#2849).
  return new ScopeIgnore(
    buildDefaultIgnore(rootDir, strict),
    roots.map((root) => ({ root, matcher: buildDefaultIgnore(path.join(rootDir, root), strict) })),
    loadExcludeMatcher(rootDir),
    include,
    include ? includeStaticRoots(loadIncludePatterns(rootDir)) : [],
    new Set(directory === null ? [] : listGitIgnoredDirectories(rootDir, ignoredEntries, strict, directory)),
    // The scanner hands in the embedded roots it found, and filters a list
    // git made, which holds no worktree's files. Everyone else (the watcher,
    // a scoped sync) is handed single paths and has to ask.
    embeddedRoots ? null : new LinkedWorktreeProbe(rootDir),
    selected,
  );
}

/**
 * Whether an embedded repo found as a tracked gitlink (mode 160000, #1031/#1033)
 * must be SKIPPED rather than indexed. A gitlink is tracked, so `.gitignore`
 * can't untrack it — but the discovery passes for it must still honor the same
 * scope rules as every other path, or a gitignored reference/data dir full of
 * `git add`ed clones gets pulled into the index against the user's stated intent
 * (#1065). Two reasons to skip:
 *   1. It sits in a built-in default-ignored location — an npm git-dependency
 *      under `node_modules` is never project code; not even an explicit opt-in
 *      revives it (matches `findIgnoredEmbeddedRepos`).
 *   2. The parent repo's own `.gitignore` covers its path and the project did
 *      NOT opt that path in via `codegraph.json` `includeIgnored`. The gitignore
 *      rule is the user's stated intent to keep that path out of scope, exactly
 *      as for an UNtracked embedded repo — respect it by default, opt back in
 *      with `includeIgnored` (#514, #970, #976).
 * `relDir` is repoDir-relative (trailing-slashed); `prefix` is repoDir's
 * scan-root-relative path so the `includeIgnored` pattern is matched on the full
 * scan-root-relative path. `defaults` is `defaultsOnlyIgnore()` and `repoIgnore`
 * is `buildDefaultIgnore(repoDir)` (defaults + the repo's own `.gitignore`),
 * both passed in so they're built once per repo level rather than per gitlink.
 */
function gitlinkEmbeddedRepoSkipped(
  relDir: string,
  prefix: string,
  defaults: Ignore,
  repoIgnore: Ignore,
  includeIgnored: Ignore | null,
): boolean {
  if (defaults.ignores(relDir)) return true;        // default-ignored — never index, opt-in can't revive
  if (!repoIgnore.ignores(relDir)) return false;    // not ignored at all — index as before (#1031/#1033)
  // Gitignored by the repo's own rules — skip unless the project opted it in.
  return !includeIgnored?.ignores(normalizePath(prefix + relDir));
}

/**
 * Standalone discovery of every embedded repo root under `rootDir` (relative,
 * trailing-slashed) — the untracked kind (#193) always, and the gitignored kind
 * (#514) only for directories the project opted in via `codegraph.json`
 * `includeIgnored` (#622, #699); otherwise `.gitignore` is respected and they
 * are not discovered (#970, #976). Recursive (an embedded repo can embed further
 * repos). Returns [] for non-git roots: the filesystem walk handles nested repos
 * there already.
 */
export function discoverEmbeddedRepoRoots(rootDir: string): string[] {
  const selected = loadScanDirectories(rootDir);
  try {
    execFileSync('git', ['rev-parse', '--git-dir'], { cwd: rootDir, encoding: 'utf-8', timeout: 5000, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  } catch {
    return [];
  }
  const out: string[] = [];
  const defaults = defaultsOnlyIgnore();
  const includeIgnored = loadIncludeIgnoredMatcher(rootDir);
  const visit = (repoAbs: string, prefix: string): void => {
    const candidates: string[] = [];
    try {
      const o = execFileSync(
        'git',
        ['ls-files', '-z', '-o', '--exclude-standard', '--directory'],
        { cwd: repoAbs, encoding: 'utf-8', timeout: 30000, maxBuffer: 50 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }
      );
      for (const e of o.split('\0')) {
        if (e.endsWith('/') && !isWholeCwdEntry(e) && !defaults.ignores(e)) {
          candidates.push(...findNestedGitRepos(path.join(repoAbs, e), e,
            (rel) => matchesScanDirectories(prefix + rel, selected, true)));
        }
      }
    } catch { /* untracked listing failed — ignored-side discovery still runs */ }
    // Unexpanded gitlinks (mode 160000) with a real checkout on disk — embedded
    // repos `git add`ed without `.gitmodules`, or submodules not active here. The
    // untracked listing above can't see them (they're tracked), so find them the
    // same way collectGitFiles does, keeping watcher scope == indexer scope.
    // (#1031, #1033)
    try {
      const staged = lsFilesStaged(
        { cwd: repoAbs, encoding: 'utf-8', timeout: 30000, maxBuffer: 50 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }
      );
      const repoIgnore = buildDefaultIgnore(repoAbs);
      for (const entry of staged.split('\0')) {
        if (!entry || !isGitlinkEntry(entry)) continue;
        const tab = entry.indexOf('\t');
        if (tab === -1) continue;
        const rel = entry.slice(tab + 1);
        const relDir = rel.endsWith('/') ? rel : rel + '/';
        if (!matchesScanDirectories(prefix + relDir, selected, true)) continue;
        // A gitlink under a gitignored path is respected (not indexed) unless the
        // project opted it in — same rule as the untracked-ignored kind (#1065).
        if (gitlinkEmbeddedRepoSkipped(relDir, prefix, defaults, repoIgnore, includeIgnored)) continue;
        if (classifyGitDir(path.join(repoAbs, rel)) === 'embedded') candidates.push(relDir);
      }
    } catch { /* staged listing failed — other discovery still runs */ }
    candidates.push(...findIgnoredEmbeddedRepos(repoAbs, includeIgnored, prefix, selected));
    for (const rel of candidates) {
      const full = normalizePath(prefix + rel);
      out.push(full);
      visit(path.join(repoAbs, rel), full);
    }
  };
  visit(rootDir, '');
  return out;
}

/**
 * Cap on how many skipped gitignored repos the CLI hint enumerates — a huge
 * gitignored data dir full of clones must never turn the hint scan into a long
 * walk. Enough to make the point; the caller says "+N more" past this.
 */
const UNINDEXED_IGNORED_REPO_HINT_CAP = 100;

/**
 * The INVERSE of the gitignored side of {@link discoverEmbeddedRepoRoots}:
 * nested git repositories under a gitignored directory that the project has NOT
 * opted into via `codegraph.json` `includeIgnored`. These are real repos the
 * default `init`/`index` deliberately skips because `.gitignore` excludes them
 * (#970, #976) — most visibly the "super-repo `.gitignore`s its child repos"
 * layout (#1156), where `init` at the parent correctly indexes ~nothing while
 * `init` inside each child works. The CLI uses this to turn that silent empty
 * index into an actionable hint: it names the skipped repos and offers to opt
 * them in. Paths are `rootDir`-relative and trailing-slashed (valid
 * `includeIgnored` patterns as-is). Returns `[]` for a non-git root (a
 * filesystem walk already descends into nested repos there), skips built-in
 * default-ignored dirs (`node_modules`, …), and is bounded so it never stalls
 * on a giant ignored tree.
 */
export function findUnindexedIgnoredRepos(rootDir: string): string[] {
  const selected = loadScanDirectories(rootDir);
  try {
    execFileSync('git', ['rev-parse', '--git-dir'], { cwd: rootDir, encoding: 'utf-8', timeout: 5000, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  } catch {
    return [];
  }
  const defaults = defaultsOnlyIgnore();
  const includeIgnored = loadIncludeIgnoredMatcher(rootDir);
  const repos: string[] = [];
  for (const dir of listIgnoredDirs(rootDir)) {
    if (defaults.ignores(dir)) continue; // node_modules etc. — never project code
    if (includeIgnored?.ignores(normalizePath(dir))) continue; // already opted in — nothing to nag about
    for (const repo of findNestedGitRepos(path.join(rootDir, dir), dir,
      (rel) => matchesScanDirectories(rel, selected, true))) {
      // Per-repo opt-in check, mirroring findIgnoredEmbeddedRepos: a child
      // pattern (`repos/a/`) doesn't match the parent dir above but DOES
      // cover this repo — it's indexed, so don't nag about it (#1295).
      if (includeIgnored?.ignores(normalizePath(repo))) continue;
      repos.push(repo);
      if (repos.length >= UNINDEXED_IGNORED_REPO_HINT_CAP) return repos;
    }
  }
  return repos;
}

/**
 * The `codegraph.json` `includeIgnored` pattern that opts in exactly the repo
 * at `repoDir`, a root-relative, trailing-slashed path from
 * {@link findUnindexedIgnoredRepos}. Patterns are gitignore syntax, so the
 * path is anchored to the root (a bare `child/` also matches every `child/`
 * below it) and its `*` and `[` are escaped (#2849). The `ignore` matcher has
 * no working escape for `?`, so a `?` stays a one-character wildcard.
 */
export function includeIgnoredPatternFor(repoDir: string): string {
  return '/' + repoDir.replace(/[*[]/g, '\\$&');
}

/**
 * Discover embedded repos hidden by `repoDir`'s OWN gitignore rules: for each
 * gitignored directory, search for nested `.git` roots. Returns repo paths
 * relative to `repoDir`, trailing-slashed.
 *
 * OPT-IN ONLY. Walking into a gitignored directory contradicts what every other
 * tool (and CodeGraph's own `git ls-files` foundation) does — `.gitignore`
 * excludes. So this returns `[]` unless the project opted the directory in via
 * `codegraph.json` `includeIgnored`; without that, a gitignored dir — including
 * a huge reference/data dir full of nested clones — is left untouched (#970,
 * #976). When opted in, it restores the super-repo-of-clones behavior (#622,
 * #699). `prefix` is the scan-root-relative path of `repoDir`, so a pattern like
 * `services/` opts that whole subtree in at any recursion depth. Built-in
 * default excludes (`node_modules`, …) are always skipped.
 */
function findIgnoredEmbeddedRepos(repoDir: string, includeIgnored: Ignore | null, prefix: string, selected: readonly string[] = ['.'], scan?: DiscoveryScan): string[] {
  if (!includeIgnored) return [];
  const defaults = defaultsOnlyIgnore();
  const excluded = scan ? loadExcludeMatcher(scan.workspaceRoot) : null;
  const repos: string[] = [];
  const directory = localGitDirectory(prefix, scan);
  // Git may reject a collapsed ignored parent that is broader than its
  // literal pathspec. Start at the selected directory instead of listing
  // that parent and visiting its unrelated children.
  const ignoredDirectories = directory && gitPathIsIgnored(repoDir, directory)
    ? [directory] : listIgnoredDirs(repoDir, scan !== undefined, directory);
  for (const dir of ignoredDirectories) {
    if (defaults.ignores(dir)) continue;
    const nested = findNestedGitRepos(path.join(repoDir, dir), dir,
      (rel) => matchesSelection(prefix + rel, selected, scan, true) &&
        !excluded?.ignores(normalizePath(prefix + rel)) &&
        (!scan || registrationTargetAllowed(path.join(repoDir, rel), scan, true)), scan !== undefined);
    if (includeIgnored.ignores(normalizePath(prefix + dir))) {
      // The whole ignored dir is opted in — every nested repo under it counts.
      repos.push(...nested);
    } else {
      // A single gitignore rule often covers the PARENT of the opted-in
      // repos: `.gitignore: /repos/` lists `repos/` as ONE ignored entry,
      // while `includeIgnored: ["repos/a/"]` (the CLI hint's own suggested
      // spelling) names the child — which never matches the parent path, so
      // the opt-in silently did nothing (#1295). Match each nested repo
      // root individually so both spellings work. The walk is bounded
      // (depth/entry caps in findNestedGitRepos) and only runs when
      // includeIgnored is configured at all.
      repos.push(...nested.filter((r) => includeIgnored.ignores(normalizePath(prefix + r))));
    }
  }
  return repos;
}

/**
 * `git ls-files -z -s -t`, expanding submodules where git allows it.
 *
 * `--recurse-submodules` could not be combined with `-s` before git 2.36:
 * `builtin/ls-files.c` listed `show_stage` among the modes that die, and the
 * check is unconditional — it does not look at whether the repo actually has
 * submodules, so every call fails on older git. Ubuntu 22.04 LTS (2.34.1) and
 * Debian 11 (2.30.2) are both below that line.
 *
 * Letting the throw escape cost far more than submodule expansion: it unwound
 * the whole git-visible pass, so `includeIgnored`, gitlink recursion and the
 * `codegraph.json` include allowlist silently stopped applying and files went
 * missing from the index with no error (#1549). Retry without the flag instead
 * — `-s` is the part that matters here, since gitlink detection reads the mode
 * bits, and embedded repos are reached through the gitlink recursion anyway.
 */
class IncompleteGitListingError extends Error {}

function gitListing(args: string[], opts: ExecFileSyncOptionsWithStringEncoding, strict: boolean, directory?: string): string {
  if (directory) args = ['--literal-pathspecs', ...args, '--', directory];
  if (!strict) return execFileSync('git', args, { ...opts, stdio: ['pipe', 'pipe', 'pipe'] });
  // A zero exit can still report that some locations couldn't be read.
  const result = spawnSync('git', args, { ...opts, stdio: ['pipe', 'pipe', 'pipe'] });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr.trim()}`);
  if (result.stderr.trim()) throw new IncompleteGitListingError(result.stderr.trim());
  return result.stdout;
}

function localGitDirectory(prefix: string, scan?: DiscoveryScan): string | undefined {
  const directory = scan?.realRoot ? `${scan.directory}/` : '';
  return directory.startsWith(prefix) && directory !== prefix ? directory.slice(prefix.length) : undefined;
}

function gitPathIsIgnored(repoDir: string, relativeDirectory: string): boolean {
  const result = spawnSync('git', ['check-ignore', '--no-index', '-q', '--', './' + relativeDirectory], {
    cwd: repoDir, encoding: 'utf8', timeout: 5000, windowsHide: true,
  });
  if (result.error) throw result.error;
  if (result.status === 0) return true;
  if (result.status === 1) return false;
  throw new IncompleteGitListingError(result.stderr.trim());
}

function lsFilesStaged(gitOpts: ExecFileSyncOptionsWithStringEncoding, strict = false, local = false, directory?: string): string {
  // Git's recursive staged listing does not support a literal directory
  // pathspec reliably. Local discovery follows the scoped gitlinks itself.
  if (local) return gitListing(['ls-files', '-z', '-s', '-t'], gitOpts, strict, directory);
  try {
    return gitListing(['ls-files', '-z', '-s', '-t', '--recurse-submodules'], gitOpts, strict);
  } catch (error) {
    if (strict && (error instanceof IncompleteGitListingError || !(error instanceof Error) ||
      !/unsupported option|can only be used/i.test(error.message))) throw error;
    return gitListing(['ls-files', '-z', '-s', '-t'], gitOpts, strict);
  }
}

/** Whether an {@link lsFilesStaged} entry, `<tag> <mode> <object> <stage>\t<path>`, is a gitlink. */
function isGitlinkEntry(entry: string): boolean {
  return entry.slice(2, 8) === '160000';
}

/**
 * Collect git-visible files (tracked + untracked, .gitignore-respected) from the
 * git repository rooted at `repoDir`, adding each to `files` with `prefix`
 * prepended so paths stay relative to the original scan root.
 *
 * Recurses into embedded git repositories — nested repos that are NOT submodules
 * (independent clones living inside the workspace, common in CMake "super-repo"
 * layouts). The parent repo's `git ls-files` cannot see into them: tracked output
 * skips them entirely, and untracked output reports them only as an opaque
 * "subdir/" entry (trailing slash) rather than expanding their files. Each
 * embedded repo is its own git boundary, so we re-run `git ls-files` inside it.
 * (See issue #193.) GITIGNORED embedded repos are invisible even to that; they
 * are discovered separately via `findIgnoredEmbeddedRepos` (#514) but ONLY for
 * directories the project opted in through `codegraph.json` `includeIgnored`
 * (`includeIgnored` here, threaded from the scan root) — by default `.gitignore`
 * is respected and they stay out (#970, #976). Every embedded repo root (however
 * found) is recorded in `embeddedRoots` so callers can exempt its files from the
 * parent's own gitignore rules.
 */
function collectGitFiles(repoDir: string, prefix: string, files: Set<string>, embeddedRoots?: Set<string>, includeIgnored: Ignore | null = null, gitlinks?: string[], selected: readonly string[] = ['.'], scan?: DiscoveryScan): void {
  reportCurrentDirectory(repoDir);
  if (!matchesSelection(prefix, selected, scan, true)) return;
  if (scan && !registrationTargetAllowed(repoDir, scan, true)) return;
  const excluded = scan ? loadExcludeMatcher(scan.workspaceRoot) : null;
  const gitOpts = { cwd: repoDir, encoding: 'utf-8' as const, timeout: 30000, maxBuffer: 50 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'] as ['pipe', 'pipe', 'pipe'], windowsHide: true };

  // Tracked files. --recurse-submodules pulls in files from active submodules,
  // which the index would otherwise represent only as a commit pointer.
  // Without this, monorepos using submodules index 0 files. (See issue #147.)
  // Note: --recurse-submodules only supports -c/--cached and --stage modes — it
  // can't be combined with -o, so untracked files are gathered separately below.
  //
  // We use --stage (-s) rather than -c so each entry carries its file mode. That
  // lets us spot gitlink entries (mode 160000) that --recurse-submodules did NOT
  // expand: a nested repo `git add`ed without a `.gitmodules` entry, or a
  // submodule that isn't active/initialized in this checkout. Such a gitlink
  // falls through every pass — it's tracked, so the untracked `-o` listing below
  // never reports it, and --recurse-submodules only expands ACTIVE submodules —
  // so its source would be silently skipped, leaving only the super-repo's own
  // files indexed. We collect those gitlinks here and recurse into them below.
  // (An active submodule is expanded inline by --recurse-submodules and so never
  // surfaces as a 160000 entry — only the unhandled gitlinks do.) (#1031, #1033)
  //
  // -z gives NUL-separated, unquoted output so non-ASCII (e.g. CJK) paths
  // survive verbatim. Without it git octal-escapes and double-quotes such paths
  // (the core.quotepath default), and the quoted form never matches a real file
  // on disk → those files are silently dropped from the index. (#541) With -s the
  // path follows a TAB after the `<mode> <object> <stage>` prefix.
  //
  // -t puts a status letter and a space before that prefix, and `S` is
  // skip-worktree: git lists the path without looking for it. A sparse checkout
  // leaves such files out of the working tree, so a sparse clone of a large repo
  // names tens of thousands of files that are not there, and every later pass
  // would try to read them. The bit alone does not say the file is gone, though:
  // `update-index --skip-worktree` hides local edits to a file that stays where
  // it is, so the disk decides.
  const gitlinkRels: string[] = [];
  const directory = localGitDirectory(prefix, scan);
  const tracked = lsFilesStaged(gitOpts, scan !== undefined, !!scan?.realRoot, directory);
  for (const entry of tracked.split('\0')) {
    if (!entry) continue;
    const tab = entry.indexOf('\t');
    if (tab === -1) continue; // --stage always emits "<tag> <mode> <object> <stage>\t<path>"
    const rel = entry.slice(tab + 1);
    if (isGitlinkEntry(entry)) {
      gitlinkRels.push(rel); // an unexpanded gitlink — recursed into below, not a source file itself
      gitlinks?.push(normalizePath(prefix + rel));
      continue;
    }
    if (!matchesSelection(prefix + rel, selected, scan)) continue;
    if (entry[0] === 'S' && scan?.realRoot && !registrationTargetAllowed(path.join(repoDir, rel), scan, false)) continue;
    if (entry[0] === 'S' && !fs.existsSync(path.join(repoDir, rel))) continue;
    files.add(normalizePath(prefix + rel));
  }

  // Untracked files (submodules manage their own untracked state). Embedded git
  // repos surface here as a single "subdir/" entry that git refuses to descend
  // into — recurse into those as their own repos so their source gets indexed.
  const untracked = gitListing(['ls-files', '-z', '-o', '--exclude-standard'], gitOpts, scan !== undefined, directory);
  for (const rel of untracked.split('\0')) {
    if (!rel) continue;
    if (rel.endsWith('/')) {
      if (scan && !matchesSelection(prefix + rel, selected, scan, true)) continue;
      // git only emits a trailing-slash directory entry for an embedded repo.
      // Guard with a .git check anyway, and skip anything else exactly as git
      // itself skips it (we never descend into a non-repo opaque dir). Never
      // descend into default-ignored locations — an embedded repo inside
      // node_modules is an npm git-dependency, not project code.
      const childDir = path.join(repoDir, rel);
      if (defaultsOnlyIgnore().ignores(rel) || excluded?.ignores(normalizePath(prefix + rel))) continue;
      if (scan && !registrationTargetAllowed(childDir, scan, true)) continue;
      // A git worktree surfaces here as an opaque untracked dir too — skip it,
      // it's a duplicate working view of an already-indexed repo (#848).
      if (classifyGitDir(childDir, scan !== undefined) === 'embedded') {
        embeddedRoots?.add(normalizePath(prefix + rel));
        collectGitFiles(childDir, prefix + rel, files, embeddedRoots, includeIgnored, gitlinks, selected, scan);
      }
      continue;
    }
    if (matchesSelection(prefix + rel, selected, scan)) files.add(normalizePath(prefix + rel));
  }

  // Gitlink entries (mode 160000) that --recurse-submodules left unexpanded —
  // an embedded repo `git add`ed without `.gitmodules`, or a submodule not
  // active/initialized in this checkout. When such a gitlink has a real working
  // tree on disk it is distinct first-party code we must index as its own
  // embedded repo: the tracked pass skipped its contents and the untracked pass
  // never sees it (it's tracked, not "other"). A gitlink with no checkout on disk
  // (an uninitialized submodule — empty dir, no `.git`) has nothing to index and
  // is left alone, as is a submodule worktree (a duplicate view, #945). (#1031, #1033)
  if (gitlinkRels.length > 0) {
    const defaults = defaultsOnlyIgnore();
    const repoIgnore = buildDefaultIgnore(repoDir, scan !== undefined);
    for (const rel of gitlinkRels) {
      const relDir = rel.endsWith('/') ? rel : rel + '/';
      if (!matchesSelection(prefix + relDir, selected, scan, true)) continue;
      if (excluded?.ignores(normalizePath(prefix + relDir))) continue;
      // A gitlink under a gitignored path is respected (not indexed) unless the
      // project opted it in via `includeIgnored` — keep tracked gitlinks under
      // the same scope rule as the untracked-ignored kind below (#1065).
      if (gitlinkEmbeddedRepoSkipped(relDir, prefix, defaults, repoIgnore, includeIgnored)) continue;
      const childDir = path.join(repoDir, rel);
      if (scan && !registrationTargetAllowed(childDir, scan, true)) continue;
      // 'embedded' = a real .git checkout on disk; 'worktree' and 'none' are skipped.
      if (classifyGitDir(childDir, scan !== undefined) !== 'embedded') continue;
      embeddedRoots?.add(normalizePath(prefix + relDir));
      collectGitFiles(childDir, prefix + relDir, files, embeddedRoots, includeIgnored, gitlinks, selected, scan);
    }
  }

  // Embedded repos hidden by THIS repo's ignore rules (`/packages/` in a
  // super-repo .gitignore) never appear in any listing above. By default they
  // stay hidden — `.gitignore` is respected (#970, #976). They are recursed into
  // only when the project opted the directory in via `codegraph.json`
  // `includeIgnored` (#622, #699), which `findIgnoredEmbeddedRepos` enforces.
  for (const rel of findIgnoredEmbeddedRepos(repoDir, includeIgnored, prefix, selected, scan)) {
    embeddedRoots?.add(normalizePath(prefix + rel));
    collectGitFiles(path.join(repoDir, rel), prefix + rel, files, embeddedRoots, includeIgnored, gitlinks, selected, scan);
  }
}

/**
 * Whether the repository `rootDir` sits in gitignores `rootDir` itself. Git
 * then lists nothing inside it, so the git-backed scan and change detection
 * both step aside for the directory walk. Asked only of a folder below its
 * repository's root.
 */
function isIgnoredByEnclosingRepo(rootDir: string): boolean {
  try {
    // git check-ignore exits 0 if the path IS ignored, 1 if not
    execFileSync(
      'git',
      ['check-ignore', '-q', path.resolve(rootDir)],
      { cwd: rootDir, encoding: 'utf-8', timeout: 5000, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }
    );
    return true;
  } catch {
    return false;
  }
}

/** {@link gitRepoPrefix} answers, by folder. */
const gitRepoPrefixes = new Map<string, string>();

/**
 * Where `dir` sits in its git repository: '' at the repository's root, else the
 * path from the root with a trailing slash (`app/`). Throws when `dir` is in no
 * repository. `git status --porcelain` prints every path from the repository's
 * root, whichever folder it runs in, so a project below the root takes this
 * off (#1636). A folder with its own `.git` is a repository or worktree root and
 * costs no git call; any other answer is kept, since a folder's place in its
 * repository does not move under a running process.
 */
function gitRepoPrefix(dir: string): string {
  if (fs.existsSync(path.join(dir, '.git'))) return '';
  const key = path.resolve(dir);
  let prefix = gitRepoPrefixes.get(key);
  if (prefix === undefined) {
    prefix = normalizePath(execFileSync(
      'git',
      ['rev-parse', '--show-prefix'],
      { cwd: dir, encoding: 'utf-8', timeout: 5000, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }
    ).trim());
    gitRepoPrefixes.set(key, prefix);
  }
  return prefix;
}

/**
 * Get all files visible to git (tracked + untracked but not ignored).
 * Respects .gitignore at all levels (root, subdirectories) and descends into
 * embedded (nested, non-submodule) git repos. Returns null on failure
 * (non-git project) so callers can fall back to a filesystem walk.
 */
function getGitVisibleFiles(
  rootDir: string,
  onManifestEvidence?: (evidence: ManifestEvidence) => void,
  onDiscoveryFailure?: OnDiscoveryFailure,
  scan?: DiscoveryScan,
): Set<string> | null {
  reportCurrentDirectory(rootDir);
  const selected = loadScanDirectories(rootDir);
  if (selected.length === 0) return new Set();
  let gitRoot: string | undefined;
  try {
    // Check if the project directory is gitignored by a parent repo.
    // When rootDir lives inside a parent git repo that ignores it,
    // `git ls-files` returns nothing — fall back to filesystem walk.
    gitRoot = execFileSync(
      'git',
      ['rev-parse', '--show-toplevel'],
      { cwd: rootDir, encoding: 'utf-8', timeout: 5000, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }
    ).trim();

    if (path.resolve(gitRoot) !== path.resolve(rootDir) && isIgnoredByEnclosingRepo(rootDir)) {
      // Directory is gitignored by parent repo — fall back to filesystem walk
      logDebug('project root is gitignored by a parent repo — falling back to filesystem walk', {
        rootDir,
        gitRoot,
      });
      return null;
    }

    const files = new Set<string>();
    const embeddedRoots = new Set<string>();
    const gitlinks: string[] = [];
    const includeIgnored = loadIncludeIgnoredMatcher(rootDir);
    let repoPrefix = '';
    if (scan?.realRoot) {
      // A pathspec inside an embedded repository cannot see through its root.
      // Check only the named ancestors and enter each admitted repo boundary.
      const exclude = loadExcludeMatcher(rootDir);
      const defaults = defaultsOnlyIgnore();
      for (const ancestor of localDirectories(scan.directory)) {
        const rel = ancestor + '/';
        if (exclude?.ignores(rel)) return new Set();
        const candidate = path.join(rootDir, ancestor);
        const kind = classifyGitDir(candidate, true);
        if (kind === 'worktree') return collectIncludedFilesForRoot(rootDir, onDiscoveryFailure, scan);
        if (kind !== 'embedded') continue;
        if (defaults.ignores(rel) || (gitPathIsIgnored(path.join(rootDir, repoPrefix), rel.slice(repoPrefix.length)) &&
            !includeIgnored?.ignores(rel))) return collectIncludedFilesForRoot(rootDir, onDiscoveryFailure, scan);
        repoPrefix = rel;
        embeddedRoots.add(rel);
      }
    }
    collectGitFiles(path.join(rootDir, repoPrefix), repoPrefix, files, embeddedRoots, includeIgnored, gitlinks, selected, scan);
    // Apply built-in default ignores uniformly — to tracked files too, since
    // committing a dependency/build dir doesn't make it project code. A
    // `.gitignore` negation (e.g. `!vendor/`) is the explicit opt-in. (issue #407)
    // Files inside an EMBEDDED repo are matched against that repo's own rules,
    // not the parent's: the parent's .gitignore hides the child repo from git,
    // not from the index. (#514)
    const ignoredEntries: string[] | undefined = onManifestEvidence ? [] : undefined;
    const localDirectory = localGitDirectory('', scan);
    const ignoredDirectoryScope = localDirectory && (repoPrefix || gitPathIsIgnored(rootDir, localDirectory))
      ? null : localDirectory;
    const ig = buildScopeIgnore(rootDir, embeddedRoots, ignoredEntries, scan !== undefined, ignoredDirectoryScope);
    // What git's listings say about the package manifests the workspace walk
    // reads, taken from the lists this scan made anyway: every file git
    // lists, before any scope rule, and what it ignores. A full sync compares
    // it with what the last walk found (see trustedManifestList).
    if (onManifestEvidence && !scan) {
      // Directory allowlists filter `files` during collection. A narrow list
      // cannot certify all workspace manifests, so retain discovery fallback.
      onManifestEvidence(manifestEvidence(rootDir, files, ignoredEntries!,
        selected.includes('.') && embeddedRoots.size === 0 && gitlinks.length === 0 && !fs.existsSync(path.join(gitRoot, '.gitmodules'))));
    }
    const visible = new Set([...files].filter((f) => !ig.ignores(f)));
    // Force-include first-party source the project whitelisted in
    // `codegraph.json` `include`. These are gitignored, so `git ls-files` never
    // listed them above — discover them directly off disk and add them. (The
    // common SVN+Git dual-VCS case: source committed to SVN, gitignored out of
    // Git, but still wanted in the graph.)
    for (const f of collectIncludedFilesForRoot(rootDir, onDiscoveryFailure, scan)) visible.add(f);
    return visible;
  } catch (error) {
    if (scan && (gitRoot !== undefined || hasGitMarker(rootDir))) throw error;
    // Any failure here (git missing, a `git rev-parse`/`ls-files` timeout or
    // buffer overrun under load, an unreadable repo, unsupported flag combo on
    // older git, etc.) silently sent every caller to `scanDirectoryWalk` with
    // zero signal that the fast git-delegated path was skipped — making reports
    // like #1567 (nested-`.gitignore`-excluded `node_modules` walked into)
    // hard to triage, since both ignore implementations look correct in
    // isolation but there was no way to tell which one ran. Log it under the
    // existing CODEGRAPH_DEBUG gate so a future report can confirm or rule out
    // the fallback in one step.
    logDebug('git-based file listing unavailable — falling back to filesystem walk', {
      rootDir,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

function hasGitMarker(rootDir: string): boolean {
  for (let dir = rootDir; ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, '.git'))) return true;
    if (path.dirname(dir) === dir) return false;
  }
}

/**
 * Result of git-based change detection.
 * Returns null when git is unavailable (non-git project or command failure),
 * signaling the caller to fall back to full filesystem scan.
 */
interface GitChanges {
  modified: string[];  // M, MM, AM — files to re-hash + re-index
  added: string[];     // ?? — new untracked files to index
  deleted: string[];   // D — files to remove from DB
}

/**
 * Use `git status` to detect changed files instead of scanning every file.
 * Returns null on failure so callers fall back to full scan.
 *
 * Recurses into embedded repos — the untracked kind (#193: the parent's status
 * collapses them to an opaque `?? subdir/` entry) always, and the gitignored
 * kind (#514: they never appear in the parent's status at all) only for
 * directories opted in via `codegraph.json` `includeIgnored` (#622, #699) —
 * running `git status` inside each, so changes in a multi-repo workspace sync
 * without a full rescan. By default a gitignored dir is left alone, matching the
 * full-index scan (#970, #976). Deleting an ENTIRE embedded repo dir is the one
 * case this cannot see (the child status that would report the deletions is gone
 * with it); a full `codegraph index` reconciles that.
 */
export function getGitChangedFiles(rootDir: string, sinceCommit?: string | null): GitChanges | null {
  try {
    // `git status` only ever describes the WORKING TREE, so a change that has
    // been committed leaves no entry and never enters the candidate set — the
    // hash comparison in getChangedFiles is correct but is never reached for
    // it, and `pendingChanges` reads 0 while the index is genuinely behind
    // (#1829). `sinceCommit` — the commit the index was last brought up to
    // date at — adds the other half: what has been committed since. Callers
    // that hold no such stamp still get exactly what they always did, the
    // working-tree changes.
    const changes: GitChanges = { modified: [], added: [], deleted: [] };
    // Custom extension → language overrides from the project's codegraph.json,
    // so change detection sees the same custom-extension files the full index does.
    const overrides = loadExtensionOverrides(rootDir);
    const isSource = (filePath: string): boolean => isSourceFile(filePath, overrides, rootDir);
    // A project in a folder below its repository's root (#1636). Git can say
    // nothing about a folder its repository ignores: decline, as the scan
    // does, so callers take the full scan that indexed the project.
    const repoPrefix = gitRepoPrefix(rootDir);
    if (repoPrefix && isIgnoredByEnclosingRepo(rootDir)) return null;
    collectGitStatus(rootDir, '', changes, isSource, loadIncludeIgnoredMatcher(rootDir), loadExcludeMatcher(rootDir), sinceCommit ?? undefined, repoPrefix, loadScanDirectories(rootDir));
    return changes;
  } catch {
    return null;
  }
}

/**
 * Metadata key: the commit the index was last brought up to date at. Written by
 * a full index AND by every successful sync — unlike the extraction stamp, which
 * a sync must not advance because it only touches a subset of files. This one is
 * about the tree; failed file paths remain explicit retry candidates. (#1829)
 */
export const INDEXED_AT_COMMIT_KEY = 'indexed_at_commit';

/**
 * Metadata key: the sparse checkout the index was last brought up to date at
 * ({@link sparseCheckoutStamp}), written with {@link INDEXED_AT_COMMIT_KEY} by a
 * full index and a full sync. Git says nothing when a checkout changes shape: the
 * files that come and go are skip-worktree, or were. Absent on an index built
 * before the stamp, which then reports no such change.
 */
const INDEXED_SPARSE_CHECKOUT_KEY = 'indexed_sparse_checkout';

/** HEAD's commit sha, or null in a non-git repo or one with no commits yet. */
export function getGitHeadSha(rootDir: string): string | null {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: rootDir, encoding: 'utf-8', timeout: 5000, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    }).trim() || null;
  } catch {
    return null;
  }
}

/**
 * The environment for the git commands change detection runs, which only read.
 *
 * With git's "optional locks" on, `git status` writes the stat info it
 * refreshed back to the index, and to do that it takes `.git/index.lock` right
 * after the refresh and holds it through the diff and the whole untracked scan.
 * Change detection runs on every sync — the watcher's, `codegraph sync` and
 * `codegraph status`, and the MCP tools' freshness checks — and the watcher
 * wakes exactly when a commit, a checkout or a hook churns files, so the user's
 * `git add` or `git checkout` started inside that window failed at once with
 * "index.lock: File exists" (#3295). `GIT_OPTIONAL_LOCKS=0` skips only that
 * write-back: the output is the same, and the user's next git command refreshes
 * the index itself. An environment variable rather than `--no-optional-locks`,
 * which a git older than 2.15 would reject.
 */
function readOnlyGitEnv(): NodeJS.ProcessEnv {
  return { ...process.env, GIT_OPTIONAL_LOCKS: '0' };
}

/**
 * NUL-delimited status/path pairs for every path committed
 * between `sinceCommit` and HEAD. Empty when the stamp IS HEAD, which is the
 * common case — one cheap git call on the hot path.
 */
function gitCommittedChangesSince(repoDir: string, sinceCommit: string): string[] {
  // NUL framing preserves Unicode, quotes, tabs and newlines in Git paths.
  // Let command failures reach getGitChangedFiles: [] would falsely mean clean.
  const out = execFileSync('git', ['diff', '--relative', '--name-status', '--no-renames', '-z', sinceCommit, 'HEAD', '--', '.'], {
    cwd: repoDir, encoding: 'utf-8', timeout: 10000, maxBuffer: 50 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    env: readOnlyGitEnv(),
  });
  return out.split('\0');
}

/**
 * Can an INDEX trust the git fast path, given the commit it was built at?
 *
 * False means "fall back to the full scan" — the expensive path that compares
 * every file on disk against the DB, and the only correct read when git cannot
 * say what happened between the stamp and now:
 *
 *  - stamp present but unknown to this repo (rebase, gc, shallow clone, a stamp
 *    from a different checkout) — history moved under the index.
 *  - stamp absent while the repo HAS commits — an index built before stamping
 *    existed. One full scan; the next sync stamps it and the fast path returns.
 *
 * A repo with NO commits keeps the fast path with or without a stamp: every
 * file is untracked, so `git status` already sees all of them. Callers with no
 * index behind them (the exported `getGitChangedFiles`) never ask this — a
 * working-tree diff is the whole of what they wanted. (#1829)
 */
export function canTrustGitFastPath(rootDir: string, sinceCommit?: string | null): boolean {
  const head = getGitHeadSha(rootDir);
  if (head == null) return true; // no commits (or not a git repo — caller handles that)
  if (!sinceCommit) return false;
  if (sinceCommit === head) return true;
  try {
    execFileSync('git', ['cat-file', '-e', `${sinceCommit}^{commit}`], {
      cwd: rootDir, encoding: 'utf-8', timeout: 5000, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * `repoPrefix` is where `repoDir` sits in its repository ({@link gitRepoPrefix}):
 * '' for a repository root, which every embedded repo below is, and the
 * folder's path from the root (`app/`) for a project below it (#1636).
 */
function collectGitStatus(repoDir: string, prefix: string, out: GitChanges, isSource: (filePath: string) => boolean, includeIgnored: Ignore | null = null, exclude: Ignore | null = null, sinceCommit?: string, repoPrefix = '', selected: readonly string[] = ['.']): void {
  reportCurrentDirectory(repoDir);
  if (!matchesScanDirectories(prefix, selected, true)) return;
  const output = execFileSync(
    'git',
    // `-uall` lists individual untracked files instead of collapsing an
    // entirely-untracked directory into one `?? dir/` entry, which would
    // otherwise be dropped here (only embedded git repos are recursed into
    // below). Nested untracked git repos still collapse to `?? repo/` even
    // with `-uall` — git never crosses a repo boundary — so the recursion
    // still handles them. (#1213)
    // Below the repository's root, `-- .` keeps the report to this folder:
    // git reports the whole repository otherwise. A root runs the command
    // it always did.
    repoPrefix
      ? ['status', '--porcelain', '--no-renames', '-z', '-uall', '--', '.']
      : ['status', '--porcelain', '--no-renames', '-z', '-uall'],
    // Read-only: never take `.git/index.lock` from under the user's git (#3295).
    { cwd: repoDir, encoding: 'utf-8', timeout: 10000, maxBuffer: 50 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: readOnlyGitEnv() }
  );

  // This repo's own ignore rules — built-in defaults (#407) plus its .gitignore.
  // Change detection must exclude the SAME files the full index does, but git
  // status hides neither: it ignores nothing for *tracked* paths, and the
  // built-in defaults aren't gitignore at all. Without this filter a committed
  // vendor/ dir, or a tracked file under a .gitignored dir, surfaces here as a
  // change — so `codegraph status` (which reads getChangedFiles) reports a
  // pending edit the full index never tracks and `sync` never clears. Matching
  // `repoDir`-relative `rel` at each recursion level mirrors getGitVisibleFiles'
  // ScopeIgnore: every embedded repo is judged by ITS OWN rules, never the
  // parent's, and a project below its repository's root by its own. (#766)
  const ig = buildDefaultIgnore(repoDir);

  // One classifier for both candidate sources below, so a committed change is
  // filtered by exactly the rules a working-tree change is (#766, #999, #1829).
  const classify = (statusCode: string, rel: string): void => {
    const filePath = normalizePath(prefix + rel);
    if (!isSource(filePath)) return;

    if (statusCode.includes('D')) {
      // Deletions stay unfiltered: getChangedFiles acts on one only when the
      // path is already tracked in the DB, where removal is always correct — and
      // that lets a newly-excluded dir's stale rows clean themselves up. (#766)
      out.deleted.push(filePath);
      return;
    }
    if (!matchesScanDirectories(filePath, selected)) return;

    // Added (`??`) / modified files inside an excluded dir must not enter the
    // index — match against the `repoDir`-relative path, same as the full scan. (#766)
    if (ig.ignores(rel)) return;
    // User `codegraph.json` `exclude` (#999) is project-root-relative, so it's
    // matched against the full path — sync must not re-add a tracked file the
    // full index now keeps out. Deletions above stay unfiltered so a file that
    // WAS indexed before an exclude was added still cleans itself out.
    if (exclude && exclude.ignores(filePath)) return;

    if (statusCode === '??') {
      out.added.push(filePath);
    } else {
      // M, MM, AM, A (staged), etc. — treat as modified. getChangedFiles
      // re-decides added-vs-modified from the DB, so a committed `A` that the
      // index never saw still lands in `added`.
      out.modified.push(filePath);
    }
  };

  const untrackedDirs: string[] = [];
  for (const line of output.split('\0')) {
    if (line.length < 4) continue; // Minimum: "XY file"

    const statusCode = line.substring(0, 2);
    let rel = normalizePath(line.substring(3));
    // Porcelain paths run from the repository's root, whatever the cwd: take
    // them back to this folder, and leave out anything outside it.
    if (repoPrefix) {
      if (!rel.startsWith(repoPrefix) || rel.length === repoPrefix.length) continue;
      rel = rel.slice(repoPrefix.length);
    }

    // Untracked directory entries (trailing slash) may hide an embedded repo —
    // collect for the recursion below instead of treating as a file.
    if (statusCode === '??' && rel.endsWith('/')) {
      untrackedDirs.push(rel);
      continue;
    }

    classify(statusCode, rel);
  }

  // Committed but unindexed: everything between the commit this index was last
  // brought up to date at and HEAD. `git status` cannot see these — committing
  // is precisely what removes a file from its output — so without this pass a
  // `git commit` makes a real pending change read as zero (#1829). The stamp
  // belongs to the ROOT repo, so the embedded-repo recursion below passes none.
  if (sinceCommit) {
    const fields = gitCommittedChangesSince(repoDir, sinceCommit);
    for (let i = 0; i + 1 < fields.length; i += 2) {
      classify(`${fields[i]!.charAt(0)} `, normalizePath(fields[i + 1]!));
    }
  }

  // Recurse embedded repos found under untracked dirs (at the dir itself or
  // nested deeper). Gitignored dirs are walked only for the directories the
  // project opted in via `includeIgnored`; by default `.gitignore` is respected
  // and they are left alone (#970, #976), mirroring the full-index scan.
  for (const rel of untrackedDirs) {
    for (const repoRel of findNestedGitRepos(path.join(repoDir, rel), rel,
      (nested) => matchesScanDirectories(prefix + nested, selected, true))) {
      collectGitStatus(path.join(repoDir, repoRel), prefix + repoRel, out, isSource, includeIgnored, exclude, undefined, '', selected);
    }
  }
  for (const rel of findIgnoredEmbeddedRepos(repoDir, includeIgnored, prefix, selected)) {
    collectGitStatus(path.join(repoDir, rel), prefix + rel, out, isSource, includeIgnored, exclude, undefined, '', selected);
  }
}

/**
 * Recursively scan a directory for source files.
 *
 * In git repos, uses `git ls-files` (inherently respects .gitignore at all
 * levels), then keeps files with a supported source extension. For non-git
 * projects, falls back to a filesystem walk that parses .gitignore itself.
 */
export function scanDirectory(
  rootDir: string,
  onProgress?: (current: number, file: string) => void
): string[] {
  // Custom extension → language overrides from the project's codegraph.json.
  const overrides = loadExtensionOverrides(rootDir);

  // Fast path: use git to get all visible files (respects .gitignore everywhere)
  const gitFiles = getGitVisibleFiles(rootDir);
  if (gitFiles) {
    const files: string[] = [];
    let count = 0;
    for (const filePath of gitFiles) {
      reportCurrentFile(filePath);
      if (isSourceFile(filePath, overrides, rootDir)) {
        files.push(filePath);
        count++;
        onProgress?.(count, filePath);
      }
    }
    return files;
  }

  // Fallback: walk filesystem for non-git projects
  return scanDirectoryWalk(rootDir, onProgress);
}

/**
 * Async variant of scanDirectory that yields to the event loop periodically,
 * allowing worker threads to receive and render progress messages.
 */

/**
 * What a scan saw but could not index, tallied by extension.
 *
 * Filled during the walk the scan already performs — a project of unsupported
 * files is otherwise indistinguishable from an empty one, because unsupported
 * extensions are filtered out at discovery and never counted anywhere (#1502).
 */
export interface ScanSkipStats {
  /** Lowercased extension (with dot) → how many files carried it. */
  unsupportedByExtension: Map<string, number>;
}

/** Record one file the scan declined to index. */
function tallySkip(stats: ScanSkipStats | undefined, rel: string): void {
  if (!stats) return;
  const ext = path.extname(rel).toLowerCase();
  if (!ext) return;
  stats.unsupportedByExtension.set(ext, (stats.unsupportedByExtension.get(ext) ?? 0) + 1);
}

export async function scanDirectoryAsync(
  rootDir: string,
  onProgress?: (current: number, file: string) => void,
  stats?: ScanSkipStats,
  /** Given what git's listings say about the package manifests (git repositories only; see ManifestEvidence). */
  onManifestEvidence?: (evidence: ManifestEvidence) => void,
  /** Observed filesystem discovery failures; silence does not certify complete enumeration. */
  onDiscoveryFailure?: OnDiscoveryFailure,
  scan?: DiscoveryScan,
): Promise<string[]> {
  // Custom extension → language overrides from the project's codegraph.json.
  const overrides = loadExtensionOverrides(rootDir);

  const gitFiles = getGitVisibleFiles(rootDir, onManifestEvidence, onDiscoveryFailure, scan);
  if (gitFiles) {
    const files: string[] = [];
    let count = 0;
    for (const filePath of gitFiles) {
      if (scan?.realRoot) {
        try {
          if (!registrationTargetAllowed(path.join(rootDir, filePath), scan, false)) continue;
        } catch (error) {
          discoveryFailureReporter(rootDir, onDiscoveryFailure)(path.join(rootDir, filePath), error);
          continue;
        }
      } else if (scan && !registrationTargetAllowed(path.join(rootDir, filePath), scan, false)) continue;
      reportCurrentFile(filePath);
      if (discoveredSourceFile(filePath, overrides, rootDir, scan)) {
        files.push(filePath);
        count++;
        onProgress?.(count, filePath);
        // Yield every 100 files so worker threads can render progress
        if (count % 100 === 0) {
          await new Promise<void>(r => setImmediate(r));
        }
      } else {
        tallySkip(stats, filePath);
      }
    }
    return files;
  }

  return scanDirectoryWalk(rootDir, onProgress, stats, onDiscoveryFailure, scan);
}

/**
 * Filesystem walk fallback for non-git projects.
 */
function scanDirectoryWalk(
  rootDir: string,
  onProgress?: (current: number, file: string) => void,
  stats?: ScanSkipStats,
  onDiscoveryFailure?: OnDiscoveryFailure,
  scan?: DiscoveryScan,
): string[] {
  const files: string[] = [];
  let count = 0;
  const visitedDirs = new Set<string>();
  const selected = loadScanDirectories(rootDir);
  if (selected.length === 0) return files;
  const reportFailure = discoveryFailureReporter(rootDir, onDiscoveryFailure);
  // Custom extension → language overrides from the project's codegraph.json.
  const overrides = loadExtensionOverrides(rootDir);

  // A .gitignore matcher scoped to the directory that declared it. Patterns in
  // a nested .gitignore are relative to that directory, so we keep the dir
  // alongside the matcher and test paths relative to it — mirroring how git
  // applies .gitignore files at every level.
  interface ScopedIgnore {
    dir: string;
    ig: Ignore;
  }

  const loadIgnore = (dir: string): ScopedIgnore | null => {
    const giPath = path.join(dir, '.gitignore');
    if (!scan && !fs.existsSync(giPath)) return null;
    // readGitignorePatterns is defensive: a non-UTF-8 (DLP-encrypted) or
    // uncompilable .gitignore is skipped/filtered with a warning, never thrown
    // (issue #682) — so the per-file `.ignores()` calls below can't crash.
    const patterns = readGitignorePatterns(giPath, scan !== undefined);
    return patterns ? { dir, ig: ignore().add(patterns) } : null;
  };

  const isIgnored = (fullPath: string, isDir: boolean, matchers: ScopedIgnore[]): boolean => {
    if (!matchesSelection(normalizePath(path.relative(rootDir, fullPath)), selected, scan, isDir)) return true;
    for (const { dir, ig } of matchers) {
      let rel = normalizePath(path.relative(dir, fullPath));
      if (!rel || escapesRoot(rel)) continue; // not under this matcher's dir
      if (isDir) rel += '/'; // dir-only rules (e.g. `build/`) only match with the slash
      if (ig.ignores(rel)) return true;
    }
    return false;
  };

  function walk(dir: string, matchers: ScopedIgnore[]): void {
    reportCurrentDirectory(dir);
    let realDir: string;
    try {
      if (scan && !registrationTargetAllowed(dir, scan, true)) return;
      realDir = fs.realpathSync(dir);
    } catch (error) {
      logDebug('Skipping unresolvable directory', { dir });
      reportFailure(dir, error);
      return;
    }

    if (visitedDirs.has(realDir)) {
      logDebug('Skipping already-visited directory (symlink cycle)', { dir, realDir });
      return;
    }
    visitedDirs.add(realDir);

    // This directory's own .gitignore (if present) applies to everything below it.
    // The root's .gitignore is already merged into the seeded base matcher (so a
    // negation there can override a built-in default), so skip it here.
    const own = dir === rootDir ? null : loadIgnore(dir);
    const active = own ? [...matchers, own] : matchers;

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      logDebug('Skipping unreadable directory', { dir, error: String(error) });
      reportFailure(dir, error);
      return;
    }

    // A linked git worktree is a second working view of a repo, not more
    // code: the git listing has skipped one since #848, and this walk indexed
    // every symbol of it again, right beside its repo in a plain folder of
    // repos (#3495). Its `.git` is a FILE among the entries just read, so a
    // folder without one costs nothing more, and only that file is opened.
    // The root is indexed whatever it is: CodeGraph run inside a worktree
    // gets here when git cannot answer for it.
    if (
      dir !== rootDir &&
      entries.some((entry) => entry.name === '.git' && !entry.isDirectory()) &&
      gitFileNamesWorktree(path.join(dir, '.git'), !!scan)
    ) {
      logDebug('Skipping linked git worktree', { dir });
      return;
    }

    for (const entry of entries) {
      // Never descend into git internals or any CodeGraph data directory
      // (the active one or a sibling another environment created — #636).
      if (entry.name === '.git' || isCodeGraphDataDir(entry.name)) continue;

      const fullPath = path.join(dir, entry.name);
      const relativePath = normalizePath(path.relative(rootDir, fullPath));
      if (scan && !matchesSelection(relativePath, selected, scan, entry.isDirectory() || entry.isSymbolicLink())) continue;
      reportCurrentFile(fullPath);

      if (entry.isSymbolicLink()) {
        if (scan && isIgnored(fullPath, true, active) && isIgnored(fullPath, false, active)) continue;
        try {
          if (scan && !registrationTargetAllowed(fullPath, scan, true)) continue;
          const realTarget = fs.realpathSync(fullPath);
          const stat = fs.statSync(realTarget);
          if (stat.isDirectory()) {
            if (!isIgnored(fullPath, true, active)) {
              walk(fullPath, active);
            }
          } else if (stat.isFile()) {
            if (!isIgnored(fullPath, false, active) && (!scan || registrationTargetAllowed(fullPath, scan, false))) {
              if (discoveredSourceFile(relativePath, overrides, rootDir, scan)) {
                files.push(relativePath);
                count++;
                onProgress?.(count, relativePath);
              } else {
                tallySkip(stats, relativePath);
              }
            }
          }
        } catch (error) {
          logDebug('Skipping broken symlink', { path: fullPath });
          reportFailure(fullPath, error);
        }
        continue;
      }

      if (entry.isDirectory()) {
        if (!isIgnored(fullPath, true, active)) {
          walk(fullPath, active);
        }
      } else if (entry.isFile()) {
        if (!isIgnored(fullPath, false, active)) {
          if (discoveredSourceFile(relativePath, overrides, rootDir, scan)) {
            files.push(relativePath);
            count++;
            onProgress?.(count, relativePath);
          } else {
            tallySkip(stats, relativePath);
          }
        }
      }
    }
  }

  // Seed a base matcher with the built-in default ignores (merged with the root
  // .gitignore so a negation can override). Nested .gitignores still layer per-dir.
  const baseMatchers: ScopedIgnore[] = [{ dir: rootDir, ig: buildDefaultIgnore(rootDir, scan !== undefined) }];
  // Project `codegraph.json` `exclude` patterns (#999), rooted at the project so
  // `isIgnored` matches them against root-relative paths — same coverage the
  // git path gets via ScopeIgnore, for non-git projects.
  const exclude = loadExcludeMatcher(rootDir);
  if (exclude) baseMatchers.push({ dir: rootDir, ig: exclude });
  if (scan?.realRoot) {
    for (const rel of localDirectories(scan.directory)) {
      const dir = path.join(rootDir, rel);
      if (isIgnored(dir, true, baseMatchers)) break;
      if (rel === scan.directory) {
        walk(dir, baseMatchers);
        break;
      }
      if (classifyGitDir(dir, true) === 'worktree') break;
      const own = loadIgnore(dir);
      if (own) baseMatchers.push(own);
    }
  } else {
    walk(rootDir, baseMatchers);
  }

  // Force-include first-party source whitelisted in `codegraph.json` `include`
  // — the walk above honours `.gitignore`, so anything gitignored was dropped;
  // add it back here (deduped). Mirrors the git path's union.
  const included = collectIncludedFilesForRoot(rootDir, onDiscoveryFailure, scan);
  if (included.size > 0) {
    const seen = new Set(files);
    for (const f of included) {
      if (!seen.has(f)) {
        files.push(f);
        seen.add(f);
      }
    }
  }
  return files;
}

/**
 * What tells a file's nodes apart across a re-index, coarsest first. (kind,
 * name) is the #899 key and settles every name a file defines once; a name it
 * defines more than once — the same method on two classes, a method's
 * overloads — is split further by qualified name, then by signature (#2276).
 */
const REINDEX_IDENTITY_TIERS: ReadonlyArray<(n: NodeIdentity) => string> = [
  (n) => `${n.kind}\0${n.name}`,
  (n) => n.qualifiedName,
  (n) => n.signature ?? '',
];

function groupNodeIdentities(
  nodes: readonly NodeIdentity[],
  key: (n: NodeIdentity) => string
): Map<string, NodeIdentity[]> {
  const groups = new Map<string, NodeIdentity[]>();
  for (const n of nodes) {
    const k = key(n);
    const group = groups.get(k);
    if (group) group.push(n);
    else groups.set(k, [n]);
  }
  return groups;
}

/**
 * Pair each node a file had before a re-index with the node that replaces it,
 * old id → new id. Ids embed the start line, so they can't be compared across
 * an edit. Each tier of {@link REINDEX_IDENTITY_TIERS} splits the groups the
 * one before left ambiguous, and a group down to one node on each side is a
 * pair. Nodes still identical after every tier (overloads in a language that
 * records no signature) pair by position, but only when both sides have the
 * same number of them. Anything else stays unpaired: the caller re-resolves
 * its edges from their original reference instead of handing them all to
 * whichever same-named node happens to come last (#2276).
 */
function pairReindexedNodes(
  prior: readonly NodeIdentity[],
  next: readonly NodeIdentity[]
): Map<string, string> {
  const pairs = new Map<string, string>();
  const byPosition = (a: NodeIdentity, b: NodeIdentity) =>
    a.startLine - b.startLine || a.startColumn - b.startColumn;
  const pairGroups = (before: readonly NodeIdentity[], after: readonly NodeIdentity[], tier: number): void => {
    const key = REINDEX_IDENTITY_TIERS[tier]!;
    const afterGroups = groupNodeIdentities(after, key);
    for (const [k, group] of groupNodeIdentities(before, key)) {
      const match = afterGroups.get(k);
      if (!match) continue;
      if (group.length === 1 && match.length === 1) {
        pairs.set(group[0]!.id, match[0]!.id);
      } else if (tier + 1 < REINDEX_IDENTITY_TIERS.length) {
        pairGroups(group, match, tier + 1);
      } else if (group.length === match.length) {
        const a = [...group].sort(byPosition);
        const b = [...match].sort(byPosition);
        for (let i = 0; i < a.length; i++) pairs.set(a[i]!.id, b[i]!.id);
      }
    }
  };
  pairGroups(prior, next, 0);
  return pairs;
}

/**
 * Extraction orchestrator
 */
export class ExtractionOrchestrator {
  private rootDir: string;
  private queries: QueryBuilder;
  /**
   * Names of frameworks detected for this project, populated by indexAll().
   * Passed to extractFromSource so framework-specific extractors (route nodes,
   * middleware, etc.) run after the tree-sitter pass. Cleared if detection
   * hasn't run yet so single-file re-index paths can detect on the spot.
   */
  private detectedFrameworkNames: string[] | null = null;
  /**
   * What the last detection read, so a sync can tell when it went stale
   * (#2516): the indexed source files it read or probed, which a sync's own
   * change lists cover, and every other path with what was there then
   * ({@link diskSignature}): the manifests, like `package.json`, that no sync
   * reports. Null until detection runs.
   */
  private detectionInputs: { sourceFiles: Set<string>; diskPaths: Map<string, string> } | null = null;
  /** Files were added or removed since the last detection: the file list it read is out of date. */
  private detectionFileListChanged = false;
  /**
   * What the last full scan's git listings said about the package manifests
   * (see ManifestEvidence): null when it listed no git repository, or before
   * a full index or full sync has scanned. Taken once by the caller.
   */
  private manifestEvidence: ManifestEvidence | null = null;
  /**
   * What detection read, by project-relative path, kept between detections: a
   * source file until a sync changes it, any other path while its signature
   * holds. Detecting again then reads only what changed, not the couple of
   * hundred files some detectors sample (react-native-bridge reads up to 200).
   * The contents are kept only while {@link keepDetectionContents} says so.
   */
  private detectionReads = new Map<string, { full: string; signature: string; content?: string | null }>();
  /**
   * Whether detection keeps what it read for the next detection: in a graph
   * that watches the project, which detects again as files change. A one-off
   * sync detects once, and what Spring's detector reads (every `.java` file of
   * a project without Spring, 50 MB on elasticsearch) would only sit in memory
   * through the rest of the sync, raising its peak. The signatures are kept
   * either way; they are what tells a later sync whether to detect again.
   */
  private keepDetectionContents = false;
  /**
   * Scope matcher for SCOPED syncs, memoized on the mtimes of the two root
   * files it is derived from (`codegraph.json`, `.gitignore`). See
   * {@link scopedSyncMatcher}.
   */
  private scopedMatcher: { key: string; matcher: ScopeIgnore } | null = null;

  constructor(rootDir: string, queries: QueryBuilder) {
    this.rootDir = rootDir;
    this.queries = queries;
  }

  /** Scope is independent of Git: config.yaml lives in the ignored data dir. */
  scopeFingerprint(directories: readonly string[] = loadScanDirectories(this.rootDir)): string {
    const extensions = Object.entries(loadExtensionOverrides(this.rootDir)).sort();
    return crypto.createHash('sha256').update(JSON.stringify({
      directories,
      exclude: loadExcludePatterns(this.rootDir),
      include: loadIncludePatterns(this.rootDir),
      includeIgnored: loadIncludeIgnoredPatterns(this.rootDir),
      ...(extensions.length ? { extensions } : {}),
    })).digest('hex');
  }

  private removeIndexedFile(filePath: string): void {
    const incoming = this.queries.getCrossFileIncomingEdgesWithTarget(filePath);
    const refs = incoming.map((edge) => resurrectRefFromDroppedEdge(edge))
      .filter((ref): ref is UnresolvedReference => ref !== null);
    if (refs.length > 0) this.queries.insertUnresolvedRefsBatch(refs);
    this.queries.deleteFile(filePath);
  }

  /**
   * The scope matcher a scoped sync applies to the paths it was handed — the
   * same `buildScopeIgnore` the full scan uses, so an explicitly-passed path
   * that is OUT of scope (a user `exclude` in `codegraph.json`, a `.gitignore`
   * rule, a built-in default) is treated exactly as the full walk would treat
   * it: absent, hence removed if tracked, never parsed (#1590).
   *
   * Memoized on the root config + root `.gitignore` mtimes: building the
   * matcher runs embedded-repo discovery (`git ls-files`), which would defeat
   * the scoped path's whole point (skipping O(repo) work) if paid per sync.
   * Two `stat`s per sync while nothing changed. An embedded repo created
   * between config edits joins the scoped matcher on the next full sync, the
   * same lifecycle the watcher's own matcher already has.
   */
  private scopedSyncMatcher(): ScopeIgnore {
    // Bust when any root-level exclude source the matcher reads may have
    // changed. Nested `.gitignore` edits force a full watcher sync, which
    // clears this cache (see the full-reconcile branch in sync()).
    const gitDir = resolveGitDir(this.rootDir);
    const key = [
      PROJECT_CONFIG_FILENAME,
      getWorkspaceConfigPath(this.rootDir),
      '.gitignore',
      gitDir ? path.join(gitDir, 'info', 'exclude') : '',
    ]
      .map((name) => {
        if (!name) return '-';
        try {
          return String(fs.statSync(path.isAbsolute(name) ? name : path.join(this.rootDir, name)).mtimeMs);
        } catch {
          return '-';
        }
      })
      .join('|');
    if (this.scopedMatcher && this.scopedMatcher.key === key) {
      // The rules are kept; which folders are linked worktrees is read again,
      // so one made (or removed) since the last sync is judged as it is now.
      this.scopedMatcher.matcher.recheckLinkedWorktrees();
      return this.scopedMatcher.matcher;
    }
    const matcher = buildScopeIgnore(this.rootDir);
    this.scopedMatcher = { key, matcher };
    return matcher;
  }

  /**
   * Build a filesystem-backed ResolutionContext sufficient for framework
   * detection. Graph-query methods (getNodesByName etc.) return empty because
   * the DB hasn't been populated yet, but detect() only uses readFile,
   * fileExists, and getAllFiles, so that's fine.
   *
   * With `inputs`, every path a detector reads or probes is recorded there,
   * and answered from {@link detectionReads} when it was read before.
   */
  private buildDetectionContext(files: string[], inputs?: NonNullable<ExtractionOrchestrator['detectionInputs']>, scan?: RegistrationScan): ResolutionContext {
    const rootDir = this.rootDir;
    const listed = inputs ? new Set(files) : null;
    const reads = inputs ? this.detectionReads : null;
    // What is at a path, once per path until a sync says it changed.
    const probe = (relativePath: string): { full: string; signature: string; content?: string | null } | null => {
      const rel = normalizePath(relativePath);
      if (scan && !inRegistrationScan(path.posix.dirname(rel).replace(/^\.$/, ''), scan, true)) return null;
      let known = reads?.get(rel);
      if (!known) {
        const full = validatePathWithinRoot(rootDir, relativePath, { readOnly: true });
        if (!full) return null;
        known = { full, signature: diskSignature(full) };
        reads?.set(rel, known);
      }
      if (inputs) {
        if (listed!.has(rel)) inputs.sourceFiles.add(rel);
        else if (!inputs.diskPaths.has(rel)) inputs.diskPaths.set(rel, known.signature);
      }
      return known;
    };
    return {
      getNodesInFile: () => [],
      getNodesByName: () => [],
      getNodesByQualifiedName: () => [],
      getNodesByKind: () => [],
      getNodesByLowerName: () => [],
      getImportMappings: () => [],
      getAllFiles: () => files,
      getProjectRoot: () => rootDir,
      fileExists: (relativePath: string) => {
        const known = probe(relativePath);
        return known !== null && known.signature !== '-';
      },
      readFile: (relativePath: string) => {
        const known = probe(relativePath);
        if (!known) return null;
        if (known.content === undefined) {
          try {
            // Framework detectors scan source by name; a file over the size
            // limit was never indexed and must not be decoded here either (#1910).
            known.content = readBoundedSourceSync(known.full).bytes?.toString('utf8') ?? null;
          } catch {
            known.content = null;
          }
        }
        return known.content;
      },
      // Monorepo support — needed by framework detect()s that probe
      // subpackage manifests (e.g. fabric-view looking at
      // packages/<sub>/package.json when the root manifest is just a
      // workspace declaration). Matches the resolver-context shape.
      listDirectories: (relativePath: string) => {
        const rel = normalizePath(relativePath).replace(/^\.$/, '');
        if (scan && !inRegistrationScan(rel, scan, true)) return [];
        const target =
          relativePath === '.' || relativePath === ''
            ? rootDir
            : path.join(rootDir, relativePath);
        // A folder appearing or going changes what a monorepo probe sees.
        if (inputs) {
          const key = normalizePath(path.relative(rootDir, target)) + '/';
          if (!inputs.diskPaths.has(key)) inputs.diskPaths.set(key, diskSignature(target, true));
        }
        try {
          return fs
            .readdirSync(target, { withFileTypes: true })
            .filter((entry) => entry.isDirectory() && (!scan || inRegistrationScan(path.posix.join(rel, entry.name), scan, true)))
            .map((entry) => entry.name);
        } catch {
          return [];
        }
      },
    };
  }

  /**
   * Detect frameworks on demand using the current scanned files (or a fresh
   * scan if none are provided). Cached on the orchestrator so repeat calls
   * inside a single run don't re-scan; a sync drops the cache when what it
   * read has changed ({@link refreshFrameworkDetection}).
   */
  private ensureDetectedFrameworks(files?: string[], registration?: { scan: RegistrationScan; knownFrameworks: readonly string[] }): string[] {
    if (this.detectedFrameworkNames !== null) return this.detectedFrameworkNames;
    const fileList = files ?? scanDirectory(this.rootDir);
    const inputs = { sourceFiles: new Set<string>(), diskPaths: new Map<string, string>() };
    const context = this.buildDetectionContext(fileList, inputs, registration?.scan);
    this.detectionInputs = inputs;
    this.detectionFileListChanged = false;
    this.detectedFrameworkNames = [...new Set([
      ...(registration?.knownFrameworks ?? []), ...detectFrameworks(context).map((r) => r.name),
    ])];
    const declared = declaredDependencies(context);
    // Keep only what this detection read, and its contents only for a graph
    // that will detect again (see keepDetectionContents).
    for (const [rel, known] of this.detectionReads) {
      if (!inputs.sourceFiles.has(rel) && !inputs.diskPaths.has(rel)) this.detectionReads.delete(rel);
      else if (!this.keepDetectionContents) known.content = undefined;
    }
    this.gatedFrameworks = new Map();
    for (const name of this.detectedFrameworkNames) {
      const deps = getFrameworkResolver(name)?.appDependencies;
      // Gated only when some manifest names the framework: otherwise detection
      // found it by other evidence and every file is its app's.
      if (deps && deps.some((d) => declared.has(d))) this.gatedFrameworks.set(name, deps);
    }
    this.appFrameworkMemo.clear();
    this.manifestDependencies.clear();
    return this.detectedFrameworkNames;
  }

  /** Detected frameworks whose extractors run only inside their own apps, with the packages that mark one. */
  private gatedFrameworks = new Map<string, readonly string[]>();
  /** `<dir>|<framework>` → does the package.json at or above `dir` declare the framework. */
  private appFrameworkMemo = new Map<string, boolean>();
  /** Directory → the dependency names its package.json declares, null without one. */
  private manifestDependencies = new Map<string, Set<string> | null>();

  /**
   * The detected frameworks whose extractors apply to `filePath`: all of them,
   * except one with `appDependencies` when neither the file's package.json nor
   * an enclosing one declares any of them.
   */
  private frameworksForFile(filePath: string, names: string[]): string[] {
    if (this.gatedFrameworks.size === 0) return names;
    const slash = filePath.lastIndexOf('/');
    const dir = slash < 0 ? '' : filePath.slice(0, slash);
    const kept = names.filter((name) => this.frameworkAppliesIn(dir, name));
    return kept.length === names.length ? names : kept;
  }

  private frameworkAppliesIn(dir: string, name: string): boolean {
    const deps = this.gatedFrameworks.get(name);
    if (!deps) return true;
    const key = `${dir}|${name}`;
    const memo = this.appFrameworkMemo.get(key);
    if (memo !== undefined) return memo;
    // The nearest manifest that names ANY gated framework decides: true-sheet's
    // root package.json declares expo-router for its example app, and its
    // `docs/` Next.js app — whose own package.json declares `next` — is not
    // an Expo app for it.
    let applies = false;
    for (let d: string | null = dir; d !== null; d = d === '' ? null : d.includes('/') ? d.slice(0, d.lastIndexOf('/')) : '') {
      const declared = this.dependenciesDeclaredIn(d);
      if (!declared) continue;
      if (deps.some((dep) => declared.has(dep))) {
        applies = true;
        break;
      }
      if ([...this.gatedFrameworks].some(([other, otherDeps]) => other !== name && otherDeps.some((dep) => declared.has(dep)))) break;
    }
    this.appFrameworkMemo.set(key, applies);
    return applies;
  }

  private dependenciesDeclaredIn(dir: string): Set<string> | null {
    if (this.manifestDependencies.has(dir)) return this.manifestDependencies.get(dir)!;
    let declared: Set<string> | null = null;
    const manifest = path.join(this.rootDir, dir, 'package.json');
    // Kept until the next detection, so an edit of this manifest must bring one about.
    const rel = dir ? `${dir}/package.json` : 'package.json';
    if (this.detectionInputs && !this.detectionInputs.diskPaths.has(rel)) this.detectionInputs.diskPaths.set(rel, diskSignature(manifest));
    try {
      const pkg = JSON.parse(readRegularFileSync(manifest, 'utf8')) as Record<string, unknown>;
      declared = new Set();
      for (const field of ['dependencies', 'devDependencies', 'peerDependencies']) {
        const group = pkg[field];
        if (group && typeof group === 'object') for (const name of Object.keys(group)) declared.add(name);
      }
    } catch { /* no or unreadable manifest */ }
    this.manifestDependencies.set(dir, declared);
    return declared;
  }

  /**
   * Keep what framework detection reads for the next detection (a graph that
   * watches the project), or stop keeping it and let it go (see
   * keepDetectionContents).
   */
  setKeepDetectionContents(keep: boolean): void {
    this.keepDetectionContents = keep;
    if (!keep) for (const known of this.detectionReads.values()) known.content = undefined;
  }

  /** The frameworks extraction last detected, or null before any detection. */
  getDetectedFrameworkNames(): string[] | null {
    return this.detectedFrameworkNames;
  }

  /**
   * Bring framework detection up to date before a sync extracts `filesToIndex`
   * (#2516). Detection is cached for the life of this orchestrator, so in a
   * long-lived process (the MCP server's watcher) a framework that arrives
   * mid-session, like Express in a new `package.json`, would otherwise be
   * missing from every file synced after it. It runs again only when what it
   * read changed: files were added or removed since, a source file it read is
   * among those changed, or a manifest it read or probed changed on disk.
   * Otherwise this costs a set lookup per changed file and a stat per manifest,
   * and when it runs, it reads again only what changed ({@link detectionReads}).
   *
   * `scannedFiles` is a full reconcile's scan. A scoped sync never walks the
   * project: the file list is the index's, which already holds this sync's
   * removals, plus the files it adds. Returns the frameworks detected when
   * detection ran.
   */
  private refreshFrameworkDetection(scannedFiles: string[] | null, filesToIndex: string[], addedFiles: string[], removedFiles: string[]): string[] | undefined {
    for (const file of filesToIndex) this.detectionReads.delete(file);
    for (const file of removedFiles) this.detectionReads.delete(file);
    const inputs = this.detectionInputs;
    let stale = this.detectedFrameworkNames === null || inputs === null || this.detectionFileListChanged ||
      filesToIndex.some((f) => inputs.sourceFiles.has(f));
    for (const [rel, signature] of inputs?.diskPaths ?? []) {
      if (diskSignature(path.join(this.rootDir, rel), rel.endsWith('/')) === signature) continue;
      stale = true;
      this.detectionReads.delete(rel);
    }
    if (!stale) return undefined;
    this.detectedFrameworkNames = null;
    return this.ensureDetectedFrameworks(scannedFiles ?? [...this.queries.getAllFilePaths(), ...addedFiles]);
  }

  private bulkExtractionStamp(files: string[], scope: string, overrides: Record<string, Language>): string {
    const frameworks = this.ensureDetectedFrameworks(files);
    // Framework names alone are not sufficient: app manifests can change
    // which framework-specific nodes a file gets without editing that file.
    const frameworkGates: Array<[string, string[]]> = [];
    if (this.gatedFrameworks.size > 0) {
      for (const file of files) this.frameworksForFile(file, frameworks);
      for (const [dir, declared] of this.manifestDependencies) {
        const names = [...this.gatedFrameworks].filter(([, deps]) => deps.some((dep) => declared?.has(dep))).map(([name]) => name);
        if (names.length > 0) frameworkGates.push([dir, names]);
      }
    }
    return hashContent(JSON.stringify({
      version: EXTRACTION_VERSION,
      scope,
      overrides: Object.entries(overrides).sort(),
      frameworks,
      activeFrameworkGates: [...this.gatedFrameworks.keys()].sort(),
      frameworkGates: frameworkGates.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0),
    }));
  }

  /**
   * Index all files in the project
   */
  async indexAll(
    onProgress?: (progress: IndexProgress) => void,
    signal?: AbortSignal,
    verbose?: boolean,
    // Writer-side backstop for deferred WAL checkpointing (#1231): returns
    // null in the normal case, or a promise to await (at this safe,
    // between-transactions boundary) when the WAL has outrun the off-thread
    // checkpointer past its hard cap. See db/wal-valve.ts.
    walBackpressure?: () => Promise<void> | null,
    load?: {
      reusableInputs: string | null;
      registration?: RegistrationScan;
      // A dedicated writer can commit in file order (#1015) on a fresh DB,
      // where the main thread performs no DB work during the parse loop.
      storeWriter?: { dbPath: string; fastInit: boolean; requireRegularFile?: boolean };
      onExtractionStart: (stamp: string, retainedInputsMatch: boolean) => void;
      beginBulkRewrite: () => void;
      onExtractionComplete: (stamp: string) => void;
    }
  ): Promise<IndexResult> {
    const tGrammar = Date.now();
    await initGrammars();
    if (process.env.CODEGRAPH_SYNTH_TIMINGS) console.error(`[phase-timing] grammar-init: ${Date.now() - tGrammar}ms`);
    const startTime = Date.now();
    const errors: ExtractionError[] = [];
    let filesIndexed = 0;
    let filesSkipped = 0;
    let filesErrored = 0;
    let totalNodes = 0;
    let totalEdges = 0;

    const log = verbose
      ? (msg: string) => { console.log(`[worker] ${msg}`); }
      : (_msg: string) => {};

    // Phase 1: Scan for files
    onProgress?.({
      phase: 'scanning',
      current: 0,
      total: 0,
    });

    // Phase attribution to stderr (same opt-in as the synthesis timings):
    // early-run 5-10s single stalls were observed on 95k-file repos but never
    // attributed — these labels settle scan vs framework-detect vs grammars.
    const tScan = Date.now();
    const overrides = loadExtensionOverrides(this.rootDir);
    const scopeFingerprint = this.scopeFingerprint();
    const skipStats: ScanSkipStats = { unsupportedByExtension: new Map() };
    this.manifestEvidence = null;
    let failedDiscoveryPath: string | undefined;
    const files = await scanDirectoryAsync(this.rootDir, (current, file) => {
      onProgress?.({
        phase: 'scanning',
        current,
        total: 0,
        currentFile: file,
      });
    }, skipStats, (evidence) => { this.manifestEvidence = evidence; }, ({ relativePath }) => { failedDiscoveryPath ??= relativePath; }, load?.registration);
    if (process.env.CODEGRAPH_SYNTH_TIMINGS) console.error(`[phase-timing] scan: ${Date.now() - tScan}ms (${files.length} files)`);
    // An unvisited directory is not evidence that its indexed descendants
    // disappeared. Fail before marking the run or sweeping any existing rows.
    if (failedDiscoveryPath !== undefined && !load?.registration) {
      throw new Error(`Incomplete source discovery at ${failedDiscoveryPath || '.'}. Fix the source access error and retry "codegraph index".`);
    }
    /** Only meaningful when nothing was indexable — see IndexResult (#1502). */
    const skipSummary = (): Pick<IndexResult, 'filesSkippedUnsupported' | 'topUnsupportedExtensions'> => {
      let total = 0;
      for (const n of skipStats.unsupportedByExtension.values()) total += n;
      if (total === 0) return {};
      const top = [...skipStats.unsupportedByExtension.entries()]
        .map(([ext, count]) => ({ ext, count }))
        .sort((a, b) => b.count - a.count || a.ext.localeCompare(b.ext))
        .slice(0, 5);
      return { filesSkippedUnsupported: total, topUnsupportedExtensions: top };
    };


    // Detect frameworks once per indexAll run using the scanned file list.
    // Names are passed to each parse call so framework-specific extractors
    // (route nodes, middleware, etc.) run after the tree-sitter pass.
    // Framework detection is reset each run so adding e.g. requirements.txt
    // between runs is picked up without restarting the process. It reads
    // everything afresh: no sync has told this process what changed on disk.
    this.detectedFrameworkNames = null;
    this.detectionReads.clear();
    const tFw = Date.now();
    const frameworkNames = this.ensureDetectedFrameworks(files);
    if (process.env.CODEGRAPH_SYNTH_TIMINGS) console.error(`[phase-timing] framework-detect: ${Date.now() - tFw}ms`);

    const extractionStamp = this.bulkExtractionStamp(files, scopeFingerprint, overrides);
    const rewrite = load?.reusableInputs !== extractionStamp;
    const previousInputs = rewrite ? null : this.queries.getAllFilesWithBulkInputs();
    const scanFiles = new Set(files);
    const trackedBeforeStore = load?.registration ? null : previousInputs ?? this.queries.getAllFiles();
    if (trackedBeforeStore?.length && !signal?.aborted) {
      // Readdir can list a name whose stat fails, and scope filtering can
      // hide a tracked path. Observe both inventories before deleting any row.
      const candidates = [...files];
      for (const { path: filePath } of trackedBeforeStore) {
        if (!scanFiles.has(filePath)) candidates.push(filePath);
      }
      const observations = readAheadInOrder(candidates, async (filePath) => ({
        filePath, observation: await observeSyncPathAsync(path.join(this.rootDir, filePath)),
      }), { maxReads: FILE_IO_BATCH_SIZE, signal });
      for await (const { filePath, observation } of observations) {
        if (observation.kind === 'unknown') {
          throw new Error(`Cannot verify source file ${filePath}. Fix the source access error and retry "codegraph index".`, { cause: observation.error });
        }
        if (observation.kind === 'absent') scanFiles.delete(filePath);
      }
    }

    if (signal?.aborted) {
      return {
        success: false,
        filesIndexed: 0,
        filesSkipped: 0,
        filesErrored: 0,
        nodesCreated: 0,
        edgesCreated: 0,
        errors: [{ message: 'Aborted', severity: 'error' }],
        durationMs: Date.now() - startTime,
      };
    }

    if (!load?.registration && this.scopeFingerprint() !== scopeFingerprint) {
      throw new Error('Index extraction settings changed during discovery. Retry "codegraph index".');
    }
    load?.onExtractionStart(extractionStamp, previousInputs?.every((file) => file.bulkExtractionInputs === extractionStamp) ?? false);
    if (rewrite) load?.beginBulkRewrite();

    // Matching hashes must not preserve wiped zero-node rows (#1541).
    this.healZeroNodeRows();

    // Re-indexing an existing workspace must remove rows whose directories
    // were deselected or excluded. Preserve surviving callers as unresolved
    // references, matching incremental sync's removal behavior.
    const reusableFiles = rewrite ? null : new Map<string, FileRecordWithBulkInputs>();
    const trackedFiles = trackedBeforeStore ?? previousInputs ?? this.queries.getAllFiles();
    for (const tracked of trackedFiles) {
      if (scanFiles.has(tracked.path) && (!load?.registration || fs.existsSync(path.join(this.rootDir, tracked.path)))) {
        // The zero-node heal may have just removed an error-free wiped row.
        if (reusableFiles && !needsZeroNodeRepair(tracked)) reusableFiles.set(tracked.path, tracked);
      } else {
        this.removeIndexedFile(tracked.path);
      }
    }

    // Phase 2: Parse files in a worker thread (keeps main thread unblocked for UI)
    const total = files.length;
    let processed = 0;

    // Emit parsing phase immediately so the progress bar appears during worker setup.
    // The yield lets the shimmer worker flush the phase transition to stdout before
    // the main thread starts synchronous grammar detection work.
    onProgress?.({
      phase: 'parsing',
      current: 0,
      total,
    });
    await new Promise(resolve => setImmediate(resolve));

    // Parse files on a pool of worker threads (keeps the main thread free for UI
    // and uses every core). Falls back to in-process parsing when the compiled
    // worker is unavailable (e.g. running from source in tests).
    const parseWorkerPath = path.join(__dirname, 'parse-worker.js');
    const useWorker = fs.existsSync(parseWorkerPath);

    const poolSize = useWorker
      ? resolveParsePoolSize(process.env.CODEGRAPH_PARSE_WORKERS, Math.max(3, os.availableParallelism()))
      : 1;
    const prepareParser = async (): Promise<ParseWorkerPool | null> => {
      const neededLanguages = preloadLanguagesForFiles(files, overrides, this.rootDir);
      if (!useWorker) {
        await loadGrammarsForLanguages(neededLanguages);
        return null;
      }
      // CODEGRAPH_PARSE_WORKERS: explicit worker count; 1 = the old single-worker
      // behaviour (the conservative rollback). Unset → clamp(cores-1, 1, 8),
      // with cores from availableParallelism — cpuset/affinity-honest, where
      // os.cpus() enumerates the host's CPUs and spawned 8 wasm workers (and
      // their grammar heaps) inside a 2-CPU container for zero extra
      // throughput (§7a.1). Floored so a 2-core box still gets 2 workers:
      // parse is worker-side CPU, and 1 worker measured 34% slower than the
      // old oversubscribed pool on the kernel-scale 2-cpuset envelope
      // (493s vs 369s) — main + store-worker don't fill the second core.
      // Read each needed grammar's WASM ONCE here and hand the bytes to every
      // worker, so spawns/respawns load grammars from memory instead of
      // re-reading them from disk (#1231: on an HDD, respawn re-reads amplify
      // the very I/O contention that caused the respawn).
      const grammarBuffers = await readGrammarWasmBytes(neededLanguages);
      const workerPool = new ParseWorkerPool({
        languages: neededLanguages,
        size: poolSize,
        // CODEGRAPH_PARSE_WORKERS names the pool outright; otherwise it starts at
        // what this many files are worth.
        expectedParses: process.env.CODEGRAPH_PARSE_WORKERS ? undefined : files.length,
        workerScriptPath: parseWorkerPath,
        recycleInterval: WORKER_RECYCLE_INTERVAL,
        parseTimeoutMs: PARSE_TIMEOUT_MS,
        log,
        grammarBuffers,
      });
      log(`Parse worker pool: up to ${poolSize} worker(s)`);
      // Full rewrite: overlap boot with the first read batches. In-place
      // re-index: let queue pressure grow a single worker only as needed.
      if (rewrite) workerPool.prewarm();
      return workerPool;
    };
    let parserReady = rewrite;
    let pool = rewrite ? await prepareParser() : null;

    // Dedicated store writer thread (fresh DB only — see the parameter doc).
    // Same availability rule as the parse pool: needs the compiled worker
    // (absent when running from source in tests → main-thread fallback).
    const storeWorkerPath = path.join(__dirname, 'store-worker.js');
    const storeWriterOpts = load?.storeWriter;
    let storeWriter: StoreWriter | null = null;
    if (
      storeWriterOpts &&
      process.env.CODEGRAPH_NO_STORE_WORKER !== '1' &&
      fs.existsSync(storeWorkerPath)
    ) {
      // Deliberately NOT awaiting ready(): worker_threads delivers messages in
      // order, so bundles posted while the worker is still booting queue
      // behind 'open'. A boot failure surfaces at the first drain() — same
      // propagation point as a store error.
      storeWriter = new StoreWriter(storeWorkerPath, storeWriterOpts.dbPath, storeWriterOpts.fastInit, storeWriterOpts.requireRegularFile);
      log('Store writer thread active');
    }
    /** Queue-depth bound for un-acked bundles (bundles hold whole node/edge arrays). */
    const STORE_WRITER_WINDOW = 64;

    /**
     * Parse one file: on the pool when available (the promise REJECTS on a worker
     * crash/timeout — the caller records it and the retry pass re-attempts), or
     * in-process synchronously as the no-worker fallback. The language is resolved
     * here on the main thread, where the codegraph.json overrides are loaded.
     */
    const parseFile = (filePath: string, content: string): Promise<ExtractionResult> => {
      const language = detectLanguage(filePath, content, overrides, this.rootDir);
      const names = this.frameworksForFile(filePath, frameworkNames);
      if (!pool) {
        reportCurrentFile(filePath);
        return Promise.resolve(extractFromSource(filePath, content, language, names));
      }
      return pool.requestParse({ filePath, content, language, frameworkNames: names });
    };

    // --- Bounded rolling-window dispatch, ordered commit ---
    // Reads overlap parsing; parses run concurrently across the pool; the
    // SQLite store has a single writer (local or dedicated). Crucially we
    // COMMIT results in original file order, not parse-completion order: the
    // resolution phase (run after indexing) resolves an ambiguous reference to one
    // of several same-named candidates by the nodes' DB insertion order, so a
    // stable commit order keeps the resulting graph deterministic — byte-identical
    // to the single-worker path — instead of drifting with parse timing. The
    // `completed` buffer holds at most ~windowSize out-of-order results, so memory
    // stays bounded.
    const windowSize = useWorker ? parseWindowSize(poolSize) : 1;
    const inFlight = new Set<Promise<void>>();
    const completed = new Map<number,
      | { ok: 'reused'; filePath: string }
      | { ok: true; filePath: string; content: string; stats: fs.Stats; result: ExtractionResult; contentHash?: string }
      | { ok: false; filePath: string; content: string; stats: fs.Stats; err: unknown; contentHash?: string }>();
    let nextSeq = 0;       // file-order sequence assigned at dispatch
    let nextToStore = 0;   // cursor: next sequence to commit
    let aborted = false;
    const timing = process.env.CODEGRAPH_SYNTH_TIMINGS
      ? { readMs: 0, readBytes: 0, parseResponseMs: 0, windowWaitMs: 0, writerWaitMs: 0 }
      : undefined;

    // Yielder for the in-order commit path: a single giant generated file's
    // store is otherwise one unyielding multi-second transaction span on the
    // main thread (5–14s single stalls measured on llvm-project), starving
    // the #850 watchdog heartbeat on slow hardware.
    const commitYield = createYielder();

    const bulkStore = (filePath: string, language: Language, result: ExtractionResult) => {
      const previous = reusableFiles?.get(filePath);
      const force = rewrite || (!!previous && (previous.language !== language ||
        ((previous.bulkExtractionInputs !== extractionStamp || !!previous.errors?.length) &&
          !result.errors.some((e) => e.severity === 'error' || e.code === 'size_exceeded'))));
      return { force, inputs: extractionStamp };
    };
    const storeResult = async (filePath: string, content: string, stats: fs.Stats, result: ExtractionResult, contentHash?: string): Promise<void> => {
      processed++;

      // WAL hard-cap backstop: between files (never mid-transaction), pause
      // the store until the off-thread checkpoint catches up. Resolves to
      // null in the normal case — a single size check, no cost.
      const bp = walBackpressure?.();
      if (bp) await bp;

      // Kernel deferred-decode results carry table sizes in kernelCounts
      // (their object arrays are empty — decode happens at the store).
      const nodeCount = result.kernelCounts?.nodes ?? result.nodes.length;
      const edgeCount = result.kernelCounts?.edges ?? result.edges.length;

      // A file whose grammar failed to load was never parsed (#2335).
      const grammarUnavailable = hasGrammarLoadFailure(result.errors);

      // Store: on the writer thread when active (fresh DB — bundles applied
      // in the same file order this chain dispatches them), else on the main
      // thread (SQLite connections are per-thread).
      const language = detectLanguage(filePath, content, overrides, this.rootDir);
      if (grammarUnavailable) {
        // Store nothing: a row from an earlier run keeps its data, and with no
        // row (or an older hash) the next sync or index retries the file.
      } else if (storeWriter) {
        const file = this.buildFileRecord(filePath, content, language, stats, nodeCount, result.errors, extractionStamp);
        if (result.kernelBuffers) {
          // Buffers go to the writer as-is; the worker decodes + finalizes.
          // The main thread's only per-file work stays O(1) + the content hash.
          storeWriter.send({
            kernel: true,
            filePath,
            language,
            buffers: result.kernelBuffers,
            file,
            ...(result.unresolvedReferences.length > 0 ? { extraRefs: result.unresolvedReferences } : {}),
          });
        } else {
          storeWriter.send(finalizeStoreBundle(result, filePath, language, file));
        }
        const waitStarted = timing && performance.now();
        await storeWriter.waitBelow(STORE_WRITER_WINDOW);
        if (timing && waitStarted !== undefined) timing.writerWaitMs += performance.now() - waitStarted;
      } else {
        const materialized = materializeKernelResult(result, filePath, language);
        await this.storeExtractionResult(filePath, content, language, stats, materialized, commitYield, contentHash, bulkStore(filePath, language, materialized));
      }

      if (result.errors.length > 0) {
        for (const err of result.errors) {
          if (!err.filePath) err.filePath = filePath;
        }
        errors.push(...result.errors);
      }

      if (grammarUnavailable) {
        filesErrored++;
      } else if (nodeCount > 0) {
        filesIndexed++;
        totalNodes += nodeCount;
        totalEdges += edgeCount;
      } else if (result.errors.some((e) => e.severity === 'error')) {
        filesErrored++;
      } else {
        // Files with no symbols but no errors (yaml, twig, properties) are
        // tracked at the file level — count them as indexed so the CLI doesn't
        // misleadingly report "No files found to index".
        const lang = detectLanguage(filePath, content, overrides, this.rootDir);
        if (isFileLevelOnlyLanguage(lang)) {
          filesIndexed++;
        } else {
          filesSkipped++;
        }
      }

      onProgress?.({ phase: 'parsing', current: processed, total, currentFile: filePath });
    };

    const reportReused = (filePath: string): void => {
      // Count covered files, not extraction work the pipeline never did.
      filesIndexed++;
      onProgress?.({ phase: 'parsing', current: ++processed, total, currentFile: filePath });
    };

    // Commit buffered parses to the DB in file order, advancing the cursor over
    // contiguous completed results. Runs after each parse settles (and once more
    // after the drain). storeResult is now async (it yields between chunked
    // inserts), so commits are SERIALIZED on a promise chain — concurrent parse
    // completions append to the chain instead of interleaving mid-store, which
    // preserves both the file-order commit invariant (#1015: resolution
    // disambiguates same-named candidates by insertion order) and the
    // single-writer discipline for SQLite. Errors are recorded and re-thrown
    // at the drain, matching the old synchronous propagation.
    let flushChain: Promise<void> = Promise.resolve();
    let flushError: unknown = null;
    const flushOrdered = (): Promise<void> => {
      flushChain = flushChain.then(async () => {
        if (aborted || flushError) return;
        try {
          while (!signal?.aborted && completed.has(nextToStore)) {
            const item = completed.get(nextToStore)!;
            completed.delete(nextToStore);
            nextToStore++;
            if (item.ok === 'reused') {
              reportReused(item.filePath);
            } else {
              const result: ExtractionResult = item.ok ? item.result : {
                nodes: [],
                edges: [],
                unresolvedReferences: [],
                errors: [{
                  message: item.err instanceof Error ? item.err.message : String(item.err),
                  filePath: item.filePath,
                  severity: 'error',
                  code: 'parse_error',
                }],
                durationMs: 0,
              };
              await storeResult(item.filePath, item.content, item.stats, result, item.contentHash);
            }
          }
        } catch (err) {
          flushError = err;
        }
      });
      return flushChain;
    };

    // Dispatch one file's parse (parses run concurrently across the pool), tagged
    // with its file-order sequence so flushOrdered commits results in order. The
    // backpressure below bounds how far parsing runs ahead of the in-order commit.
    const feed = (filePath: string, content: string, stats: fs.Stats, contentHash?: string): void => {
      const seq = nextSeq++;
      const p = (async () => {
        const parseStarted = timing && performance.now();
        try {
          const result = await parseFile(filePath, content);
          completed.set(seq, { ok: true, filePath, content, stats, result, contentHash });
        } catch (parseErr) {
          completed.set(seq, { ok: false, filePath, content, stats, err: parseErr, contentHash });
        }
        if (timing && parseStarted !== undefined) timing.parseResponseMs += performance.now() - parseStarted;
        flushOrdered();
      })();
      const tracked = p.finally(() => { inFlight.delete(tracked); });
      inFlight.add(tracked);
    };
    const waitForWindow = async (): Promise<void> => {
      // Backpressure on the dispatched-but-not-yet-committed count (in-flight +
      // buffered), not just in-flight: a slow file sitting at the commit cursor
      // lets later parses finish and buffer, which would otherwise grow without
      // bound. Wait for parses to settle (each may advance the cursor) until the
      // window has room. When nothing is in flight but the window is still full,
      // the async commit chain is what's behind — await it so the cursor
      // advances (buffered items hold whole file contents, so this bound is
      // load-bearing for memory). Once a store has failed the cursor never
      // moves again — flushOrdered returns at once — so stop waiting and let
      // the drain below rethrow; waiting would spin on microtasks forever,
      // pinning a core and starving every timer in the process.
      if (nextSeq - nextToStore < windowSize || flushError || signal?.aborted) return;
      const waitStarted = timing && performance.now();
      while (nextSeq - nextToStore >= windowSize && !flushError && !signal?.aborted) {
        if (inFlight.size > 0) await Promise.race(inFlight);
        else await flushOrdered();
      }
      if (timing && waitStarted !== undefined) timing.windowWaitMs += performance.now() - waitStarted;
    };

    const readSource = async (filePath: string) => {
      const started = timing && performance.now();
      try {
        // Follow in-root symlinks the scanner descended into (#935); still reject '..' escapes.
        const fullPath = validatePathWithinRoot(this.rootDir, filePath, { allowSymlinkEscape: true });
        if (!fullPath) {
          logWarn('Path traversal blocked in source reader', { filePath });
          return { filePath, content: null, stats: null, error: new Error('Path traversal blocked') };
        }
        // Oversize files never read or decode their contents (#1910).
        const { stats, bytes } = await readBoundedSource(fullPath);
        if (timing) timing.readBytes += bytes?.byteLength ?? 0;
        // An MPEG transport stream named '.ts' is not source (#1910).
        if (bytes && isMpegTsBytes(filePath, bytes)) {
          return { filePath, content: null, stats: null, skipped: true };
        }
        return { filePath, content: bytes === null ? oversizeStamp(stats.size) : bytes.toString('utf-8'), stats };
      } catch (error) {
        // Git can list a tracked path that has already vanished (#2904).
        if (isMissingPathError(error)) return { filePath, content: null, stats: null, gone: true };
        return { filePath, content: null, stats: null, error };
      } finally {
        if (timing && started !== undefined) timing.readMs += performance.now() - started;
      }
    };

    const tParseLoop = Date.now();
    // With the per-file cap, the old I/O batch size is also a bound on total
    // read-ahead source bytes. Refill while dispatch and ordered writes run.
    const reads = readAheadInOrder(files, readSource, { maxReads: FILE_IO_BATCH_SIZE, signal });
    for await (const { filePath, content, stats, error, skipped, gone } of reads) {
      if (flushError || signal?.aborted) break;

      if (skipped) {
        // Not a source file after all — counted as done, stored as nothing.
        // Counted as skipped too: the scan found it, and a file no tally
        // holds reads as one the run lost, so the index was called PARTIAL.
        processed++;
        filesSkipped++;
        onProgress?.({ phase: 'parsing', current: processed, total });
        continue;
      }

      if (gone) {
        // Listed by the scan but not on disk: skipped, stored as nothing. It
        // still counts toward the tallies, or the run would read as PARTIAL.
        processed++;
        filesSkipped++;
        onProgress?.({ phase: 'parsing', current: processed, total });
        continue;
      }

      if (error || content === null || stats === null) {
        processed++;
        filesErrored++;
        errors.push({
          message: `Failed to read file: ${error instanceof Error ? error.message : String(error)}`,
          filePath,
          severity: 'error',
          code: 'read_error',
        });
        onProgress?.({ phase: 'parsing', current: processed, total });
        continue;
      }

      // Honour MAX_SOURCE_FILE_SIZE_BYTES. Without this check, vendored generated
      // headers, minified bundles, and other multi-MB files get indexed,
      // wasting WASM heap and the worker recycle budget on inputs with no
      // useful symbols. The single-file extractFile path already enforces
      // this; the bulk path used to silently skip the check.
      if (stats.size > MAX_SOURCE_FILE_SIZE_BYTES) {
        await storeResult(filePath, content, stats, {
          nodes: [],
          edges: [],
          unresolvedReferences: [],
          errors: [{
            message: `File exceeds max size (${stats.size} > ${MAX_SOURCE_FILE_SIZE_BYTES})`,
            filePath,
            severity: 'warning',
            code: 'size_exceeded',
          }],
          durationMs: 0,
        });
        continue;
      }

      const previous = reusableFiles?.get(filePath);
      const contentHash = previous && hashContent(content);
      // A later sync or indexFiles may write under different app settings.
      // Only reuse rows that the matching bulk extraction actually wrote.
      if (previous?.bulkExtractionInputs === extractionStamp &&
        (previous.nodeCount > 0 || isFileLevelOnlyLanguage(previous.language)) && !previous.errors?.length &&
        previous.contentHash === contentHash && previous.language === detectLanguage(filePath, content, overrides, this.rootDir)) {
        if (nextSeq === nextToStore) {
          try { reportReused(filePath); }
          catch (err) { flushError = err; }
        } else {
          completed.set(nextSeq++, { ok: 'reused', filePath });
          await waitForWindow();
        }
        continue;
      }

      // Parse on the pool (main thread stays unblocked). Errors/timeouts
      // retain their place in the ordered commit and feed the retry pass.
      if (!parserReady) {
        pool = await prepareParser();
        parserReady = true;
      }
      feed(filePath, content, stats, contentHash);
      await waitForWindow();
    }
    aborted = signal?.aborted === true;

    // Drain parses still in flight (skip on abort — we tear down below instead),
    // then commit any results the cursor hasn't reached yet.
    if (!aborted) {
      await Promise.all(inFlight);
      await flushOrdered();
      if (flushError) {
        if (storeWriter) await storeWriter.close();
        // Its worker threads would otherwise outlive the failed index.
        if (pool) await pool.destroy();
        throw flushError;
      }
      // All bundles are posted; wait for the writer to apply them, then close
      // its connection BEFORE any main-thread DB work below (retry pass,
      // resolution) so exactly one connection writes at a time.
      if (storeWriter) {
        try {
          await storeWriter.drain();
        } finally {
          await storeWriter.close();
          storeWriter = null;
        }
      }
    }
    if (timing) {
      console.error(`[phase-timing] parse-loop: ${Date.now() - tParseLoop}ms`);
      // Read and parse-response times are sums over overlapping jobs, not phases.
      console.error(`[parse-pipeline-timing] read=${timing.readMs.toFixed(1)}ms (${timing.readBytes} bytes) ` +
        `parse-response=${timing.parseResponseMs.toFixed(1)}ms window-wait=${timing.windowWaitMs.toFixed(1)}ms ` +
        `writer-wait=${timing.writerWaitMs.toFixed(1)}ms`);
    }

    if (signal?.aborted || aborted) {
      if (storeWriter) await storeWriter.close();
      if (pool) await pool.destroy();
      return {
        success: false,
        filesIndexed,
        filesSkipped,
        filesErrored,
        filesDiscovered: total,
        ...skipSummary(),
        nodesCreated: totalNodes,
        edgesCreated: totalEdges,
        errors: [{ message: 'Aborted', severity: 'error' }, ...errors],
        durationMs: Date.now() - startTime,
      };
    }

    // Report 100% so the progress bar doesn't hang at 99%
    onProgress?.({
      phase: 'parsing',
      current: total,
      total,
    });

    // Yield so the shimmer worker's buffered stdout writes can flush.
    // Worker thread stdout is proxied through the main thread's event loop,
    // so synchronous work here blocks the animation from rendering.
    await new Promise(resolve => setImmediate(resolve));

    // Retry pass: files that failed due to WASM memory corruption may succeed
    // on a fresh worker with a clean heap. Recycle before each attempt so
    // every file gets the absolute cleanest WASM state possible. Timeouts are
    // retried too (#1231): most are main-thread-stall artifacts, not slow
    // parses, and this pass parses one file at a time with the store strictly
    // after each parse resolves, so the stall window can't recur here.
    const retryableErrors = errors.filter(
      (e) => e.filePath && isRetryableParseError(e)
    );

    if (retryableErrors.length > 0 && pool) {
      log(`Retrying ${retryableErrors.length} files that failed due to WASM memory errors or timeouts...`);

      // Fresh WASM heaps for the retry phase. A retry that still crashes its
      // worker makes the pool respawn it, so later retries keep landing on clean
      // workers too.
      pool.recycleAll();

      const stillFailing: typeof retryableErrors = [];

      for (const errEntry of retryableErrors) {
        const filePath = errEntry.filePath!;
        if (signal?.aborted) break;

        let content: string;
        try {
          const fullPath = validatePathWithinRoot(this.rootDir, filePath);
          if (!fullPath) continue;
          // Bounded like the first read: the file may have grown since (#1910).
          const bytes = (await readBoundedSource(fullPath)).bytes;
          if (bytes === null) continue;
          content = bytes.toString('utf8');
        } catch {
          continue;
        }

        let result: ExtractionResult;
        try {
          result = await parseFile(filePath, content);
        } catch {
          stillFailing.push(errEntry);
          continue;
        }

        // The pool hands kernel results back as an undecoded buffer transport
        // (`nodes`/`edges` EMPTY, tables in kernelBuffers). The main loop
        // decodes or forwards to the store worker; this path stores directly,
        // so decode here — otherwise a kernel-language retry passes the gate
        // below via `errors.length === 0`, stores nothing, and the file is
        // permanently recorded as "(0 symbols)" with the error erased (#1541).
        const language = detectLanguage(filePath, content, overrides, this.rootDir);
        result = materializeKernelResult(result, filePath, language);

        if (result.nodes.length > 0 || result.errors.length === 0) {
          const stats = await fsp.stat(path.join(this.rootDir, filePath));
          await this.storeExtractionResult(filePath, content, language, stats, result, commitYield, undefined, bulkStore(filePath, language, result));

          const idx = errors.indexOf(errEntry);
          if (idx >= 0) errors.splice(idx, 1);
          filesErrored--;
          filesIndexed++;
          totalNodes += result.nodes.length;
          totalEdges += result.edges.length;
          log(`Retry OK: ${filePath} (${result.nodes.length} nodes)`);
        }
      }

      // Last resort: for files that still crash on a clean worker, strip
      // comment-only lines to reduce WASM memory pressure. Many compiler
      // test files are 90%+ comments (CHECK directives) that don't contribute
      // code nodes but consume parser memory.
      if (stillFailing.length > 0) {
        log(`${stillFailing.length} files still failing — retrying with comments stripped...`);
        pool.recycleAll();

        for (const errEntry of stillFailing) {
          const filePath = errEntry.filePath!;
          if (signal?.aborted) break;

          let fullContent: string;
          try {
            const fullPath = validatePathWithinRoot(this.rootDir, filePath);
            if (!fullPath) continue;
            const bytes = (await readBoundedSource(fullPath)).bytes;
            if (bytes === null) continue;
            fullContent = bytes.toString('utf8');
          } catch {
            continue;
          }

          // Strip lines that are entirely comments (preserving line numbers
          // by replacing with empty lines so node positions stay correct)
          const stripped = fullContent
            .split('\n')
            .map(line => /^\s*\/\//.test(line) ? '' : line)
            .join('\n');

          let result: ExtractionResult;
          try {
            result = await parseFile(filePath, stripped);
          } catch {
            continue;
          }

          // Same undecoded-transport hazard as the first retry pass (#1541).
          const language = detectLanguage(filePath, fullContent, overrides, this.rootDir);
          result = materializeKernelResult(result, filePath, language);

          if (result.nodes.length > 0 || result.errors.length === 0) {
            const stats = await fsp.stat(path.join(this.rootDir, filePath));
            // Salvaged from comment-stripped source: keep a visible trace in
            // the summary instead of erasing the failure outright — the
            // stored result may be missing whatever the failing parse choked
            // on, and a silently "clean" file here is how an index quietly
            // disagrees with a later per-file sync of the same bytes (#1565).
            errEntry.severity = 'warning';
            errEntry.code = 'salvaged_stripped';
            errEntry.message = `Indexed from comment-stripped source after repeated parse failures (symbols may be incomplete until the file is re-indexed): ${errEntry.message}`;
            // This record does not certify extraction of the original bytes.
            result.errors.push(errEntry);
            await this.storeExtractionResult(filePath, fullContent, language, stats, result, commitYield, undefined, bulkStore(filePath, language, result));
            filesErrored--;
            filesIndexed++;
            totalNodes += result.nodes.length;
            totalEdges += result.edges.length;
            log(`Retry (stripped) OK: ${filePath} (${result.nodes.length} nodes)`);
          }
        }
      }
    }

    // Shut down the parse worker pool.
    if (pool) await pool.destroy();

    if (!signal?.aborted) {
      const verified = failedDiscoveryPath === undefined && filesIndexed + filesSkipped >= total &&
        errors.every((e) => e.severity !== 'error') && this.scopeFingerprint() === scopeFingerprint;
      this.queries.setMetadata('indexed_scope_config', verified ? scopeFingerprint : '');
      if (verified) {
        load?.onExtractionComplete(extractionStamp);
      }
    }

    return {
      success: !signal?.aborted && (filesIndexed > 0 || errors.filter((e) => e.severity === 'error').length === 0),
      filesIndexed,
      filesSkipped,
      filesErrored,
      filesDiscovered: total,
      ...skipSummary(),
      nodesCreated: totalNodes,
      edgesCreated: totalEdges,
      errors: signal?.aborted ? [{ message: 'Aborted', severity: 'error' }, ...errors] : errors,
      durationMs: Date.now() - startTime,
    };
  }

  /**
   * Index specific files
   */
  async indexFiles(filePaths: string[]): Promise<IndexResult> {
    const startTime = Date.now();
    const errors: ExtractionError[] = [];
    let filesIndexed = 0;
    let filesSkipped = 0;
    let filesErrored = 0;
    let totalNodes = 0;
    let totalEdges = 0;

    for (const filePath of filePaths) {
      const result = await this.indexFile(filePath);

      if (result.errors.length > 0) {
        errors.push(...result.errors);
      }

      if (hasGrammarLoadFailure(result.errors)) {
        filesErrored++; // nothing was stored (#2335)
      } else if (result.nodes.length > 0) {
        filesIndexed++;
        totalNodes += result.nodes.length;
        totalEdges += result.edges.length;
      } else if (result.errors.some((e) => e.severity === 'error')) {
        filesErrored++;
      } else {
        const tracked = this.queries.getFileByPath(filePath);
        if (tracked && isFileLevelOnlyLanguage(tracked.language)) {
          filesIndexed++;
        } else {
          filesSkipped++;
        }
      }
    }

    return {
      success: filesIndexed > 0 || errors.filter((e) => e.severity === 'error').length === 0,
      filesIndexed,
      filesSkipped,
      filesErrored,
      nodesCreated: totalNodes,
      edgesCreated: totalEdges,
      errors,
      durationMs: Date.now() - startTime,
    };
  }

  /**
   * Index a single file
   */
  async indexFile(relativePath: string): Promise<ExtractionResult> {
    return this.indexSourceFile(relativePath);
  }

  private async indexSourceFile(
    relativePath: string,
    sync?: {
      readonly snapshot?: SyncSourceSnapshot;
      readonly parsed?: SyncPreparedParse;
      readonly overrides?: Record<string, Language>;
      readonly safeFullPath?: string;
      readonly frameworkNames?: string[];
      readonly localShopify?: boolean;
      readonly forceReplace?: boolean;
      readonly assertSameRoot: () => void;
    }
  ): Promise<ExtractionResult> {
    // Indexing read: follow in-root symlinks (the `../` guard still applies), #935.
    const fullPath = sync?.safeFullPath ?? validatePathWithinRoot(this.rootDir, relativePath, { allowSymlinkEscape: true });

    if (!fullPath) {
      return {
        nodes: [],
        edges: [],
        unresolvedReferences: [],
        errors: [{ message: `Path traversal blocked: ${relativePath}`, filePath: relativePath, severity: 'error', code: 'path_traversal' }],
        durationMs: 0,
      };
    }

    // The explicit-file API must honor the same user-defined directory and
    // exclusion boundary as full indexing and sync. Preserve its historic
    // handling of .gitignore/default ignores when no restriction was set.
    // Match the logical workspace path, not a symlink target's real path.
    const relative = normalizePath(path.relative(this.rootDir, path.resolve(this.rootDir, relativePath)));
    const selected = loadScanDirectories(this.rootDir);
    const exclude = loadExcludeMatcher(this.rootDir);
    if (!matchesScanDirectories(relative, selected) || exclude?.ignores(relative)) {
      this.removeIndexedFile(relativePath);
      return {
        nodes: [], edges: [], unresolvedReferences: [], durationMs: 0,
        errors: [{ message: `Skipped file outside the configured scan scope: ${relativePath}`,
          filePath: relativePath, severity: 'warning', code: 'outside_scope' }],
      };
    }

    if (sync?.snapshot) {
      // The checkout was just checked by storeChanged. Validate the resolved
      // file too: a symlink may have been retargeted within the same checkout.
      const current = observeSyncPath(fullPath);
      if (current.kind === 'file' && sameSourceStat(sync.snapshot.stats, current.stat)) {
        return this.indexSourceContent(relativePath, sync.snapshot, sync);
      }
    }

    // Read file content and stats if there is no reusable snapshot.
    let content: string;
    let stats: fs.Stats;
    try {
      // An oversize file is stored as skipped; its bytes are never needed (#1910).
      const read = await readBoundedSource(fullPath);
      stats = read.stats;
      // An MPEG transport stream named `.ts` is not TypeScript (#1910).
      if (read.bytes !== null && isMpegTsBytes(relativePath, read.bytes)) {
        return { nodes: [], edges: [], unresolvedReferences: [], errors: [], durationMs: 0 };
      }
      content = read.bytes === null ? oversizeStamp(stats.size) : read.bytes.toString('utf8');
    } catch (error) {
      // For an explicit file request, nothing at the path is not a failure
      // (#2904). Sync already classified this path as present; let the next
      // reconciliation confirm its absence rather than completing a resume.
      if (!sync && isMissingPathError(error)) {
        return { nodes: [], edges: [], unresolvedReferences: [], errors: [], durationMs: 0 };
      }
      return {
        nodes: [],
        edges: [],
        unresolvedReferences: [],
        errors: [
          {
            message: `Failed to read file: ${error instanceof Error ? error.message : String(error)}`,
            filePath: relativePath,
            severity: 'error',
            code: 'read_error',
          },
        ],
        durationMs: 0,
      };
    } finally {
      // The fallback read can yield across a checkout replacement. A root
      // change must abort sync, not be downgraded to a retry for one file.
      sync?.assertSameRoot();
    }

    return sync
      ? this.indexSourceContent(relativePath, { content, stats }, { ...sync, parsed: undefined })
      : this.indexFileWithContent(relativePath, content, stats);
  }

  /**
   * Index a single file with pre-read content and stats.
   * Used by the parallel batch reader to avoid redundant file I/O.
   */
  async indexFileWithContent(
    relativePath: string,
    content: string,
    stats: fs.Stats
  ): Promise<ExtractionResult> {
    return this.indexSourceContent(relativePath, { content, stats });
  }

  private async indexSourceContent(
    relativePath: string,
    { content, stats, contentHash }: SourceContent,
    sync?: {
      readonly parsed?: SyncPreparedParse;
      readonly overrides?: Record<string, Language>;
      readonly safeFullPath?: string;
      readonly frameworkNames?: string[];
      readonly localShopify?: boolean;
      readonly forceReplace?: boolean;
    }
  ): Promise<ExtractionResult> {
    // Prevent `../` traversal; follow in-root symlinks like the directory walk (#935).
    const fullPath = sync?.safeFullPath ?? validatePathWithinRoot(this.rootDir, relativePath, { allowSymlinkEscape: true });
    if (!fullPath) {
      logWarn('Path traversal blocked in indexFileWithContent', { relativePath });
      return {
        nodes: [],
        edges: [],
        unresolvedReferences: [],
        errors: [{ message: 'Path traversal blocked', filePath: relativePath, severity: 'error', code: 'path_traversal' }],
        durationMs: 0,
      };
    }

    const language = sync?.localShopify ? 'liquid' :
      detectLanguage(relativePath, content, sync?.overrides ?? loadExtensionOverrides(this.rootDir),
        sync?.safeFullPath ? undefined : this.rootDir);

    // Check file size
    if (stats.size > MAX_SOURCE_FILE_SIZE_BYTES) {
      const result: ExtractionResult = {
        nodes: [],
        edges: [],
        unresolvedReferences: [],
        errors: [
          {
            message: `File exceeds max size (${stats.size} > ${MAX_SOURCE_FILE_SIZE_BYTES})`,
            filePath: relativePath,
            severity: 'warning',
            code: 'size_exceeded',
          },
        ],
        durationMs: 0,
      };
      await this.storeExtractionResult(relativePath, content, language, stats, result, createYielder(), contentHash,
        sync?.forceReplace ? { force: true } : undefined);
      return result;
    }

    // Detect language (honoring the project's codegraph.json extension overrides)
    if (!isLanguageSupported(language)) {
      return {
        nodes: [],
        edges: [],
        unresolvedReferences: [],
        errors: [],
        durationMs: 0,
      };
    }

    // Extract from source. Use cached framework names if indexAll has run,
    // otherwise detect on the spot so single-file re-index paths still emit
    // route nodes / middleware / etc.
    const frameworkNames = sync?.frameworkNames ?? this.frameworksForFile(relativePath, this.ensureDetectedFrameworks());
    reportCurrentFile(relativePath);
    const prepared = sync?.parsed;
    let result: ExtractionResult;
    if (prepared?.language === language && prepared.frameworkNames.length === frameworkNames.length &&
        frameworkNames.every((name, i) => name === prepared.frameworkNames[i])) {
      result = prepared.result;
    } else {
      // Sync preloads its grammar set. An explicit file parse has only its
      // effective language (which may depend on the source or an override).
      const routed = !sync && kernelRoutes(language);
      if (!sync && !routed) await loadGrammarsForLanguages([language]);
      result = extractFromSource(relativePath, content, language, frameworkNames);
      // Don't preload WASM for a native success, but prepare it if native
      // deferred and the fallback parser wasn't available yet.
      if (routed && hasGrammarLoadFailure(result.errors) && !isGrammarLoaded(language)) {
        await loadGrammarsForLanguages([language]);
        if (isGrammarLoaded(language)) result = extractFromSource(relativePath, content, language, frameworkNames);
      }
    }

    // Store in database
    await this.storeExtractionResult(relativePath, content, language, stats, result, createYielder(), contentHash,
      sync?.forceReplace ? { force: true } : undefined);

    return result;
  }

  /**
   * Store extraction result in database
   */
  /**
   * Delete file rows recorded with ZERO nodes so their files re-index.
   *
   * No extraction path stores an empty, error-free result for a
   * symbol-bearing language — even an empty file keeps its file node — so a
   * zero-node row is a wiped one (#1541: an interrupted parse's retry stored
   * an undecoded kernel transport). The wiped row's content hash matches the
   * on-disk bytes, so every hash-based reconcile skips the file forever;
   * deleting the row lets the normal add path repair it. File-level-only
   * languages (yaml, twig, properties) are left alone. Deleting a zero-node
   * row cascades nothing: it has no nodes, so no edges or refs either.
   */
  private healZeroNodeRows(): void {
    for (const page of this.fileInventoryPages()) {
      for (const f of page) {
        if (needsZeroNodeRepair(f)) this.queries.deleteFile(f.path);
      }
    }
  }

  /** Only a materialized page, never a SQLite cursor, can cross a sync yield. */
  private *fileInventoryPages(scan?: RegistrationScan): Iterable<readonly FileRecord[]> {
    const prefix = scan ? `${scan.directory}/` : '';
    let after: string | null = prefix || null;
    for (;;) {
      const page = this.queries.getFilesPage(after, FILE_INVENTORY_PAGE_SIZE);
      const last = page.at(-1);
      if (!last) return;
      yield scan ? page.filter((file) => inRegistrationScan(file.path, scan)) : page;
      if (prefix && !last.path.startsWith(prefix)) return;
      if (page.length < FILE_INVENTORY_PAGE_SIZE) return;
      after = last.path;
    }
  }

  private async storeExtractionResult(
    filePath: string,
    content: string,
    language: Language,
    stats: fs.Stats,
    result: ExtractionResult,
    onYield?: MaybeYield,
    precomputedHash?: string,
    options?: { readonly force: boolean; readonly inputs?: string }
  ): Promise<void> {
    // The file was never parsed: its grammar failed to load (#2335). Storing
    // this would replace the file's symbols with an empty row under the new
    // content hash, which no hash-based sync revisits. Keep whatever the index
    // has; the stale (or missing) row makes the next sync retry the file.
    if (hasGrammarLoadFailure(result.errors)) return;

    // A kernel result can arrive as an undecoded buffer transport (empty
    // node/edge arrays, tables riding in kernelBuffers). Decode it before
    // storing — persisting the transport as-is records the file as having no
    // symbols at all (#1541). No-op for already-decoded results.
    result = materializeKernelResult(result, filePath, language);

    // Bulk inserts run in bounded sub-transactions with a yield between, so a
    // giant generated file (tens of thousands of symbols) can't block the
    // event loop — and the #850 watchdog heartbeat — for the whole store.
    // That chunked path is not one atomic transaction (each insert call has
    // its own), and the files-table record still lands last, so a
    // partially-stored file has no record and re-indexes.
    const STORE_CHUNK = 2000;
    const contentHash = precomputedHash ?? hashContent(content);

    // Check if file already exists and hasn't changed. A skip/failure MARKER
    // row (zero nodes + recorded errors, #1557) never blocks a store carrying
    // real content: markers are written BEFORE the retry pass under the same
    // content hash, so treating them as "no changes" would silently discard a
    // successful retry's symbols — a permanent empty file presented as
    // recovered (the #1541 wipe, reintroduced through the marker path).
    const existingFile = this.queries.getFileByPath(filePath);
    if (!options?.force && existingFile && existingFile.contentHash === contentHash) {
      const existingIsMarker =
        existingFile.nodeCount === 0 && (existingFile.errors?.length ?? 0) > 0;
      const incomingHasContent = result.nodes.length > 0;
      // A row an older engine stored while the grammar could not load
      // (#2335) records no parse at all: any real result replaces it.
      const existingNeverParsed = hasGrammarLoadFailure(existingFile.errors);
      const recovered = existingFile.errors?.some(blocksInterruptedRecovery) && !result.errors.some(blocksInterruptedRecovery);
      if (!existingNeverParsed && !recovered && (!existingIsMarker || !incomingHasContent)) {
        return; // No changes
      }
    }

    // Re-decided on every re-index of a changed file, so a banner added (or
    // removed) by an edit is reflected on the next sync (#1500). Computed after
    // the unchanged-file early return so untouched files pay nothing.
    const generated = detectGeneratedFile(filePath, content);

    // Snapshot incoming cross-file edges BEFORE deleting this file's nodes.
    // `deleteFile` cascades to delete every edge whose source OR target is a
    // node in this file (edges.FK ... ON DELETE CASCADE). Edges whose SOURCE is
    // in this file are re-emitted by the extractor below, but edges whose SOURCE
    // is in a *different* (unchanged) file are not — they would be silently
    // dropped, which is issue #899: re-indexing a callee file severs `calls`/
    // `references` edges from callers that import it via module-attribute
    // access (`pkg.mod.fn(...)`).
    //
    // We snapshot the edges plus the identity of every node the file had, so
    // each edge can follow its old target to the re-indexed node that replaces
    // it. Node ids are `sha256(filePath:kind:name:line)`, so any line shift in
    // the callee file (e.g. a docstring-only edit above the symbol) changes
    // every target id and a naive re-insert by old id would silently drop
    // every edge. Pairing by (kind, name) — then qualified name, signature and
    // position when the file defines a name more than once (#2276) — is stable
    // across line shifts; if the symbol was renamed/removed, no pair is found
    // and the edge is re-resolved from its original reference (see below).
    const crossFileIncomingEdges = existingFile
      ? this.queries.getCrossFileIncomingEdgesWithTarget(filePath)
      : [];
    const priorNodes = crossFileIncomingEdges.length > 0
      ? this.queries.getNodeIdentitiesByFile(filePath)
      : [];

    // Filter out nodes with missing required fields before insertion.
    // This prevents FK violations when edges reference nodes that would
    // be silently skipped by insertNode() (see issue #42).
    const validNodes = result.nodes.filter((n) => n.id && n.kind && n.name && n.filePath && n.language);
    const insertedIds = new Set(validNodes.map((n) => n.id));
    const validEdges = result.edges.filter(
      (e) => insertedIds.has(e.source) && insertedIds.has(e.target)
    );
    const validRefs = result.unresolvedReferences
      .filter((ref) => insertedIds.has(ref.fromNodeId))
      .map((ref) => ({
        ...ref,
        filePath: ref.filePath ?? filePath,
        language: ref.language ?? language,
      }));

    // Fast path for the common case (everything fits one chunk): the whole
    // re-store — deleting the old rows, the new nodes, edges, refs and file
    // record, and the re-attached incoming edges — lands in ONE transaction
    // with no event-loop yields in between. Committed separately, a crash
    // after the delete left the file looking new (no snapshot next time) and
    // a crash before the re-attach left it looking current: either way other
    // files' edges into it were lost for good. Giant generated files keep the
    // chunked + yielding path below so the #850 watchdog heartbeat stays
    // serviced.
    const fitsOneChunk =
      validNodes.length <= STORE_CHUNK &&
      validEdges.length <= STORE_CHUNK &&
      validRefs.length <= STORE_CHUNK;
    if (fitsOneChunk) {
      this.queries.runInTransaction(() => {
        if (existingFile) {
          this.queries.deleteFile(filePath);
        }
        this.queries.storeFileBundle({
          nodes: validNodes,
          edges: validEdges,
          refs: validRefs,
          file: {
            path: filePath,
            contentHash,
            language,
            size: stats.size,
            modifiedAt: stats.mtimeMs,
            indexedAt: Date.now(),
            nodeCount: result.nodes.length,
            errors: result.errors.length > 0 ? result.errors : undefined,
            generated,
            bulkExtractionInputs: options?.inputs,
          },
        });
        // On a fresh bulk index crossFileIncomingEdges is [].
        if (crossFileIncomingEdges.length > 0) {
          this.reattachCrossFileEdges(crossFileIncomingEdges, priorNodes, validNodes);
        }
      });
      return;
    }

    // Delete existing data for this file
    if (existingFile) {
      this.queries.deleteFile(filePath);
    }

    // Insert nodes (chunked — see STORE_CHUNK above)
    for (let i = 0; i < validNodes.length; i += STORE_CHUNK) {
      this.queries.insertNodes(validNodes.slice(i, i + STORE_CHUNK));
      await onYield?.();
    }

    // Filter edges to only reference nodes that were actually inserted
    if (validEdges.length > 0) {
      for (let i = 0; i < validEdges.length; i += STORE_CHUNK) {
        this.queries.insertEdges(validEdges.slice(i, i + STORE_CHUNK));
        await onYield?.();
      }
    }

    // Re-insert cross-file incoming edges snapshotted before the delete,
    // moving each edge's target to the re-indexed node that replaces it (see
    // pairReindexedNodes). Node ids include the source line, so any line
    // shift in the callee file (e.g. a docstring-only edit above the symbol)
    // changes every target id and a naive re-insert by old id would drop them
    // all. `insertEdges` still filters to endpoints that exist. This closes
    // the #899 edge-drop on `sync`.
    //
    // Edges whose callee (target) was renamed/removed during the re-index, or
    // can't be told apart from a same-named sibling (#2276), are not silently
    // dropped or guessed at: each is resurrected as its ORIGINAL unresolved
    // ref (stamped on the edge as metadata.refName/refKind at creation) so
    // the same sync's resolution sweep can rebind it to the right definition
    // here or an alternative one elsewhere, or park it as status='failed' to
    // be retried when the symbol reappears — the removal-side counterpart of
    // #1240. Edges without refName (built before the stamp existed, or
    // synthesized) still drop silently: reconstructing a ref from the
    // target's plain name would strip receiver/qualifier context and risk a
    // rebind a full re-index would never make.
    if (crossFileIncomingEdges.length > 0) {
      this.reattachCrossFileEdges(crossFileIncomingEdges, priorNodes, validNodes);
    }

    // Insert unresolved references in batch with denormalized filePath/language
    for (let i = 0; i < validRefs.length; i += STORE_CHUNK) {
      this.queries.insertUnresolvedRefsBatch(validRefs.slice(i, i + STORE_CHUNK));
      await onYield?.();
    }

    // Insert file record
    const fileRecord: FileRecordWithBulkInputs = {
      path: filePath,
      contentHash,
      language,
      size: stats.size,
      modifiedAt: stats.mtimeMs,
      indexedAt: Date.now(),
      nodeCount: result.nodes.length,
      errors: result.errors.length > 0 ? result.errors : undefined,
      generated,
      bulkExtractionInputs: options?.inputs,
    };
    this.queries.upsertFile(fileRecord);
  }

  /** The FileRecord for a fresh-index store (nodeCount is the PRE-filter count). */
  private buildFileRecord(
    filePath: string,
    content: string,
    language: Language,
    stats: fs.Stats,
    nodeCount: number,
    resultErrors: ExtractionResult['errors'],
    bulkExtractionInputs: string
  ): FileRecordWithBulkInputs {
    return {
      path: filePath,
      contentHash: hashContent(content),
      language,
      size: stats.size,
      modifiedAt: stats.mtimeMs,
      indexedAt: Date.now(),
      nodeCount,
      errors: resultErrors.length > 0 ? resultErrors : undefined,
      bulkExtractionInputs,
      // Decided here, once, while the content is already in memory — never at
      // query time (#1500). The header scan short-circuits on a single
      // substring test for ~every hand-written file.
      generated: detectGeneratedFile(filePath, content),
    };
  }

  /**
   * Re-attach cross-file incoming edges snapshotted before a re-index delete
   * (#899): move each edge's target to the re-indexed node that replaces it
   * ({@link pairReindexedNodes}). Targets that vanished, or that can't be
   * told apart from a same-named sibling (#2276), are resurrected as their
   * original unresolved ref (#1240's removal-side counterpart) when the edge
   * carries its refName stamp, so resolution picks the target afresh.
   */
  private reattachCrossFileEdges(
    crossFileIncomingEdges: Array<Edge & { sourceFilePath: string; sourceLanguage: Language }>,
    priorNodes: readonly NodeIdentity[],
    validNodes: readonly NodeIdentity[]
  ): void {
    const replacementOf = pairReindexedNodes(priorNodes, validNodes);
    const reinserted: Edge[] = [];
    const resurrected: UnresolvedReference[] = [];
    for (const e of crossFileIncomingEdges) {
      const newTargetId = replacementOf.get(e.target);
      if (newTargetId) {
        reinserted.push({ source: e.source, target: newTargetId, kind: e.kind, metadata: e.metadata, line: e.line, column: e.column, provenance: e.provenance });
      } else {
        const ref = resurrectRefFromDroppedEdge(e);
        if (ref) resurrected.push(ref);
      }
    }
    if (reinserted.length > 0) {
      this.queries.insertEdges(reinserted);
    }
    if (resurrected.length > 0) {
      this.queries.insertUnresolvedRefsBatch(resurrected);
    }
  }

  /**
   * Re-open, for re-resolution, every resolution edge whose answer this sync
   * may have changed — the fix for index drift (CG-33).
   *
   * Incremental sync re-resolves only the references IN the changed files, but
   * resolution's answer is a function of the WHOLE graph: a reference binds to
   * one of the same-named definitions project-wide, so adding or removing a
   * definition of `pct` can change which `pct` every other file's `pct(...)`
   * should bind to. Those other files are never revisited, and their references
   * resolved successfully once and were deleted from `unresolved_refs`, so
   * nothing existed to revisit them with — the index kept an answer that was
   * correct against an older graph. Measured on codegraph's own long-lived
   * index: 4.3% of distinct edges differed from a clean rebuild, in BOTH
   * directions, overwhelmingly `calls`. See docs/benchmarks/index-drift-cg33.md.
   *
   * This deletes each affected edge and re-inserts it as the reference that
   * created it (the refName/refKind stamp), status='pending', for the sync's
   * resolution sweep to bind against the post-sync graph — the same input a
   * full rebuild resolves from, which is what makes the two converge.
   *
   * Deliberately conservative in three ways, because a wrong deletion is a
   * permanent edge loss while a missed rebind is only residual drift:
   * - an edge with no refName stamp (synthesized, or built by an engine older
   *   than the stamp) is left ALONE rather than reconstructed from the target's
   *   plain name, same rule as `resurrectRefFromDroppedEdge`;
   * - edges whose source is in a file this sync already re-extracted are
   *   skipped — their references were re-resolved from scratch moments ago;
   * - very common names are skipped by the per-name ceiling in
   *   `getResolutionEdgesByTargetName`, counted over the edges up to
   *   `countedUpToEdgeId` when given (those before the sync's failed-ref retry).
   *
   * Returns the number of references resurrected.
   */
  resurrectStaleResolutionEdges(definitionDelta: string[], changedFilePaths: string[], countedUpToEdgeId?: number): number {
    if (definitionDelta.length === 0) return 0;
    const alreadyFresh = new Set(changedFilePaths);
    const candidates = this.queries.getResolutionEdgesByTargetName(definitionDelta, undefined, countedUpToEdgeId);

    const edgeIds: number[] = [];
    const refs: UnresolvedReference[] = [];
    for (const e of candidates) {
      if (alreadyFresh.has(e.sourceFilePath)) continue;
      const ref = resurrectRefFromDroppedEdge(e);
      if (!ref) continue; // no stamp — never delete what we cannot restore
      edgeIds.push(e.edgeId);
      refs.push(ref);
    }
    if (refs.length === 0) return 0;

    // Delete first. The sweep re-inserts whichever edge resolution now picks,
    // and `insertEdges` is INSERT OR IGNORE against idx_edges_identity — so a
    // rebind to the same target is a clean no-op, but leaving the old row in
    // place for a rebind ELSEWHERE would keep both, turning drift into
    // duplication.
    this.queries.replaceResolutionEdgesWithUnresolvedRefs(edgeIds, refs);
    return refs.length;
  }

  /**
   * Re-open resolution edges whose answer was READ from a file this sync
   * touched, although neither end of the edge changed: a python attribute typed
   * through a factory or a base class in another file records those files as
   * `metadata.typeFrom`, as does a TS/JS receiver typed by the signature of a
   * function in another file (a callback's parameter). The definition delta
   * cannot see these — editing what a factory returns, what a base `__init__`
   * assigns or the type a callee gives its callback adds or removes no
   * definition — so without this a synced index keeps the old type forever.
   * The edges go back to pending refs; returns the files they come from, whose
   * pending rows the caller resolves.
   */
  resurrectTypeDependentEdges(touchedPaths: string[], changedFilePaths: string[]): string[] {
    const touched = new Set(touchedPaths.filter((p) => TYPE_FROM_FILE.test(p)));
    if (touched.size === 0) return [];
    const alreadyFresh = new Set(changedFilePaths);

    const edgeIds: number[] = [];
    const refs: UnresolvedReference[] = [];
    const files = new Set<string>();
    for (const e of this.queries.getEdgesWithTypeFrom()) {
      if (alreadyFresh.has(e.sourceFilePath)) continue;
      const from = e.metadata?.typeFrom;
      if (!Array.isArray(from) || !from.some((f) => typeof f === 'string' && touched.has(f))) continue;
      const ref = resurrectRefFromDroppedEdge(e);
      if (!ref) continue;
      edgeIds.push(e.edgeId);
      refs.push(ref);
      files.add(e.sourceFilePath);
    }
    if (refs.length === 0) return [];
    this.queries.replaceResolutionEdgesWithUnresolvedRefs(edgeIds, refs);
    return [...files];
  }

  /**
   * Re-open every resolution a language made, for the sync's sweep to redo
   * against the current graph — the answer when an input to that language's
   * resolution changed project-wide rather than per definition. Python
   * package roots are that kind of input: an added `__init__.py` or an edited
   * `pyproject.toml` moves where modules start for importers in files the
   * sync never touched, and CG-33's per-name rebind can't see it. Parked
   * failures are re-queued too, since some of them now resolve. Same
   * conservatism as {@link resurrectStaleResolutionEdges}: an edge without a
   * refName stamp is never deleted.
   */
  resurrectResolutionEdgesForLanguage(language: Language): number {
    return (
      this.reopenEdges(this.queries.getResolutionEdgesBySourceLanguage(language)) +
      this.queries.requeueFailedReferencesByLanguage(language)
    );
  }

  /**
   * The narrow form, for modules or packages that appeared or vanished below
   * an unchanged set of roots: re-open the edges whose target lies in
   * `targetFiles` or whose source lies under `sourceDirs`, and re-queue the
   * parked failures naming one of `moduleLeaves`. Returns the files whose
   * references were re-opened.
   */
  resurrectResolutionEdgesTouching(
    language: Language,
    scope: { targetFiles: string[]; sourceDirs: string[]; moduleLeaves: string[] }
  ): string[] {
    const files = new Set<string>();
    const edges = this.queries.getResolutionEdgesTouchingFiles(language, scope.targetFiles, scope.sourceDirs, scope.moduleLeaves);
    for (const e of edges) files.add(e.sourceFilePath);
    this.reopenEdges(edges);
    this.queries.requeueFailedReferencesByLanguage(language, scope.moduleLeaves, files);
    return [...files];
  }

  /**
   * Re-open what importers bound from a Python package whose `__init__.py`
   * was edited: in each importing file, the edges and parked failures whose
   * reference starts with a name bound from that package (`N`, `N.run`,
   * `pkg.N`). A def or re-export added, removed or repointed there moves
   * exactly those answers — `from pkg import N` prefers what `__init__.py`
   * binds over a submodule `pkg/N` — and nothing in the importer's other
   * references. A name whose import edge already lands where the package
   * binds it now is left alone, so an edit that moves nothing re-resolves
   * nothing. Returns the files whose references were re-opened.
   */
  resurrectPythonPackageImporters(bindings: Map<string, Map<string, string | null>>): string[] {
    if (bindings.size === 0) return [];
    const edges = this.queries.getResolutionEdgesFromFiles('python', [...bindings.keys()]);
    const refHead = (e: { metadata?: Record<string, unknown> }): string | null => {
      const refName = e.metadata?.refName;
      return typeof refName === 'string' ? refName.split('.')[0]! : null;
    };
    // Where each bound name's own import edge lands today.
    const bindsNow = new Map<string, string>();
    for (const e of edges) {
      const refName = e.metadata?.refName;
      if (e.kind !== 'imports' || typeof refName !== 'string' || refName.includes('.')) continue;
      const target = this.queries.getNodeById(e.target);
      if (target) bindsNow.set(`${e.sourceFilePath}\0${refName}`, `${target.filePath}\0${target.kind === 'file' ? '' : target.name}`);
    }
    const moved = new Map<string, Set<string>>();
    for (const [file, names] of bindings) {
      for (const [name, binding] of names) {
        if (binding !== null && bindsNow.get(`${file}\0${name}`) === binding) continue;
        let set = moved.get(file);
        if (!set) moved.set(file, (set = new Set()));
        set.add(name);
      }
    }
    if (moved.size === 0) return [];
    this.reopenEdges(edges.filter((e) => moved.get(e.sourceFilePath)?.has(refHead(e) ?? '') === true));
    this.queries.requeueFailedReferencesBinding('python', moved);
    return [...moved.keys()];
  }

  private reopenEdges(edges: Array<Edge & { edgeId: number; sourceFilePath: string; sourceLanguage: Language }>): number {
    const edgeIds: number[] = [];
    const refs: UnresolvedReference[] = [];
    for (const e of edges) {
      const ref = resurrectRefFromDroppedEdge(e);
      if (!ref) continue;
      edgeIds.push(e.edgeId);
      refs.push(ref);
    }
    if (refs.length > 0) this.queries.replaceResolutionEdgesWithUnresolvedRefs(edgeIds, refs);
    return refs.length;
  }

  /**
   * Sync the index with the current file state.
   *
   * Change detection is filesystem-based, never git. Default full sync uses
   * (size, mtime) to select hash candidates; those fields alone do not prove
   * content equality. Exact hints and strict full sync bypass that filter.
   */
  async sync(
    onProgress?: (progress: IndexProgress) => void,
    /**
     * Watcher fast path: the exact project-relative paths the OS reported as
     * changed. Reconcile only these paths unless existing rules require a
     * full scan; their contents are still verified when the scope widens.
     * Callers must pass undefined when the change set is not exactly known
     * (directory removals, event overflow), so discovery runs in full (#1285).
     */
    scopedPaths?: string[],
    /**
     * Writer-side WAL pressure valve (#1539). Called after every changed file
     * is stored, when no extraction transaction is open, so a checkpoint can
     * safely catch up before the next file grows the WAL further.
     */
    backpressure?: () => Promise<void> | null,
    /** Inspect changed inputs before deletion/re-extraction cascades their edges. */
    onFileChange?: (filePath: string, content?: string) => void,
    policy: {
      readonly verifyContent?: boolean;
      readonly verifyPaths?: readonly string[];
      readonly scopeFingerprint?: string;
      readonly interruptedInputs?: string;
      readonly registration?: RegistrationScan & { readonly knownFrameworks: readonly string[] };
      readonly local?: { readonly directory: string; readonly knownFrameworks: readonly string[] };
      /** Re-extract still-visible local writes under current (full) framework detection. */
      readonly replayPaths?: ReadonlySet<string>;
    } = {}
  ): Promise<SyncResult> {
    await initGrammars(); // Initialize WASM runtime (grammars loaded lazily below)
    const startTime = Date.now();
    const rootIdentity = syncRootIdentity(this.rootDir);
    const assertSameRoot = () => {
      if (syncRootIdentity(this.rootDir) !== rootIdentity) {
        throw new Error('The source root changed during sync');
      }
    };
    const scopeFingerprint = policy.scopeFingerprint ?? this.scopeFingerprint();
    const interruptedInputs = policy.interruptedInputs;
    const recoveryOverrides = interruptedInputs ? loadExtensionOverrides(this.rootDir) : undefined;
    const retryStoredErrors = (file: FileRecord): boolean => hasGrammarLoadFailure(file.errors) ||
      (!!interruptedInputs && file.errors?.some((e) => blocksInterruptedRecovery(e) && isRetryableParseError(e)) === true);
    const hasUnrecoveredError = (file?: FileRecord | null): boolean =>
      !!interruptedInputs && file?.errors?.some(blocksInterruptedRecovery) === true;
    const assertReconcileScope = () => {
      if (interruptedInputs && this.scopeFingerprint() !== scopeFingerprint) {
        throw new Error('Extraction settings changed during interrupted index recovery. Retry with the original settings or use "codegraph index" to rebuild.');
      }
    };
    const indexedScope = this.queries.getMetadata('indexed_scope_config');
    const registration = policy.registration;
    const local = policy.local;
    const replayPaths = local || registration || interruptedInputs ? undefined : policy.replayPaths;
    const skippedSymlinks = new Set<string>();
    const localScan: DiscoveryScan | undefined = local ? {
      workspaceRoot: this.rootDir, realRoot: fs.realpathSync(this.rootDir),
      indexedLanguage: (filePath) => this.queries.getFileByPath(filePath)?.language,
      skippedSymlinks,
      directory: local.directory, retry: false, omitted: [],
    } : undefined;
    const narrowScan = localScan ?? registration;
    const hints = scopedPaths?.length ? scopedPaths : policy.verifyPaths;
    const hintedPaths = hints?.length ? new Set(hints) : undefined;
    // A directory/exclusion edit affects the whole inventory. An older index
    // without a scope stamp also needs one full reconciliation.
    const isScoped = !narrowScan && !replayPaths?.size && hintedPaths !== undefined && !!scopedPaths?.length && indexedScope === scopeFingerprint;
    let filesChecked = 0;
    let filesAdded = 0;
    let filesModified = 0;
    let filesRemoved = 0;
    let nodesUpdated = 0;
    const changedFilePaths: string[] = [];
    const addedFilePaths: string[] = [];
    // Tracked with no nodes and the reason recorded (over the size limit, a
    // parse or grammar failure): if this sync stores nodes for one, it is new
    // to its importers, so it joins `addedFilePaths` once stored.
    const indexedFromSkip: string[] = [];
    const removedFilePaths: string[] = [];
    // `file\0name` definition pairs for the files this sync touches, sampled
    // BEFORE their nodes are replaced/deleted. Compared against the post-store
    // pairs below to derive `definitionDelta` (CG-33).
    const pairsBefore = new Set<string>();
    // Importers' import statements, read once per sync for the files it removes.
    const importReader = local ? null : createImportReader(this.rootDir);

    onProgress?.({
      phase: 'scanning',
      current: 0,
      total: 0,
    });

    const filesToIndex: string[] = [];
    const sourceSnapshots = new Map<string, SyncSourceSnapshot>();
    let retainedSourceBytes = 0;
    const failedFilePaths: string[] = [];
    // === Filesystem reconcile (git-independent) ===
    // The source of truth for "what changed" is the filesystem vs the indexed
    // state — never git. We enumerate the current source files and reconcile
    // each against the DB, using metadata to skip unhinted reads by default.
    // Hashing can spare a parse even when the metadata differs.
    const tSyncScan = Date.now();
    const failedDiscoveryPaths = new Set<string>();
    let currentFiles: string[];
    let inventory: Iterable<readonly FileRecord[]>;
    if (isScoped) {
      // Scoped reconcile: stat only the reported paths. filesChecked counts
      // the PATHS examined (not the files found) — it must stay non-zero even
      // when every scoped path was a deletion, because CodeGraph.watch()
      // reads `filesChecked === 0 && durationMs === 0` as the
      // lock-unavailable signature (#449).
      const unique = [...hintedPaths];
      // Scope is independent of disk presence. A caller's stale view must not
      // re-index a path the user excluded (#1590); ScopeIgnore also applies
      // include precedence. Observe the resulting candidates below.
      const scope = this.scopedSyncMatcher();
      const overrides = loadExtensionOverrides(this.rootDir);
      currentFiles = unique.filter(
        (p) => isSourceFile(p, overrides, this.rootDir) && !scope.ignores(p)
      );
      const trackedFiles: FileRecord[] = [];
      for (const p of unique) {
        const rec = this.queries.getFileByPath(p);
        if (rec) trackedFiles.push(rec);
      }
      inventory = [trackedFiles];
      filesChecked = unique.length;
      if (process.env.CODEGRAPH_SYNTH_TIMINGS) console.error(`[phase-timing] sync-scoped: ${Date.now() - tSyncScan}ms (${unique.length} paths, ${trackedFiles.length} tracked)`);
    } else {
      // Full reconcile: drop the memoized scope matcher so a nested
      // `.gitignore` / exclude-standard change that forced this full sync is
      // visible to the next scoped sync (#1728).
      this.scopedMatcher = null;
      this.manifestEvidence = null;
      const onDiscoveryFailure: OnDiscoveryFailure = ({ relativePath, error }) => {
        logDebug('Incomplete filesystem discovery during sync', { relativePath, error: String(error) });
        failedDiscoveryPaths.add(relativePath);
      };
      const scan = () => scanDirectoryAsync(this.rootDir, (current, file) => {
        onProgress?.({ phase: 'scanning', current, total: 0, currentFile: file });
      }, undefined, narrowScan ? undefined : (evidence) => { this.manifestEvidence = evidence; }, onDiscoveryFailure, narrowScan);
      if (localScan) {
        try {
          // Check named ancestors in order so even a missing selected directory
          // below an escaping symlink is not mistaken for confirmed absence.
          const contained = localDirectories(localScan.directory).every((rel) => {
            const target = localTargetPath(path.join(this.rootDir, rel), localScan, true);
            return target !== null && fs.statSync(target).isDirectory();
          });
          currentFiles = contained ? await scan() : [];
        } catch (error) {
          currentFiles = [];
          if (!isMissingPathError(error)) onDiscoveryFailure({ relativePath: localScan.directory, error });
        }
      } else {
        currentFiles = await scan();
      }
      if (process.env.CODEGRAPH_SYNTH_TIMINGS) console.error(`[phase-timing] sync-scan: ${Date.now() - tSyncScan}ms (${currentFiles.length} files)`);
      filesChecked = currentFiles.length;

      inventory = this.fileInventoryPages(narrowScan);
      // Discovery failures can hide a new source too, not just a tracked one.
      if (narrowScan) failedFilePaths.push(...failedDiscoveryPaths);
    }
    let recoveryFrameworks: string[] | undefined;
    if (interruptedInputs && recoveryOverrides) {
      if (failedDiscoveryPaths.size > 0) {
        throw new Error('Could not verify full workspace coverage. Fix the source discovery errors and retry "codegraph index --resume".');
      }
      assertReconcileScope();
      this.detectedFrameworkNames = null;
      this.detectionReads.clear();
      if (this.bulkExtractionStamp(currentFiles, scopeFingerprint, recoveryOverrides) !== interruptedInputs) {
        throw new Error('Cannot recover: the interrupted index used different extraction settings. Restore them or use "codegraph index" to rebuild.');
      }
      recoveryFrameworks = this.ensureDetectedFrameworks();
    }
    // As the pages reconcile tracked files, this set shrinks to only adds.
    const untrackedDiscovered = new Set(currentFiles);

    // Removals and the metadata pre-filter share one stat per tracked candidate.
    // `git ls-files` can list files deleted from disk and omit inaccessible ones.
    // Neither an unknown stat nor a known incomplete walk establishes absence.
    // `reconcileChecks` drives the cooperative yield shared with the adds/mods loop
    // below (see SYNC_RECONCILE_YIELD_INTERVAL / issue #905).
    let reconcileChecks = 0;
    const removeTracked = (filePath: string): void => {
      if (local) onFileChange?.(filePath);
      // Before the cascade deletes them, resurrect incoming cross-file
      // resolution edges as their original refs (#1240 removal case): the
      // callers live in files this sync will NOT revisit, so this is their
      // only chance to rebind to an alternative definition — or to park as
      // failed until the symbol reappears somewhere. (A deleted file whose
      // CALLERS are also being deleted is fine: their nodes cascade later
      // in this loop and take the resurrected rows with them.)
      // Every name this file defined is about to stop existing here, which
      // narrows the candidate set for that name repo-wide (CG-33).
      for (const pair of this.queries.getNodeNamePairsByFiles([filePath])) pairsBefore.add(pair);
      const incoming = this.queries.getCrossFileIncomingEdgesWithTarget(filePath);
      if (incoming.length > 0) {
        const resurrected = incoming
          .map((e) => resurrectRefFromDroppedEdge(e))
          .filter((r): r is UnresolvedReference => r !== null);
        if (resurrected.length > 0) {
          this.queries.insertUnresolvedRefsBatch(resurrected);
        }
      }
      if (!local) onFileChange?.(filePath);
      this.queries.deleteFile(filePath);
      removedFilePaths.push(filePath);
      filesRemoved++;
    };
    const recordUnstattable = (filePath: string, error: unknown) => {
      logDebug('Skipping unstattable file during sync', { filePath, error: String(error) });
      failedFilePaths.push(filePath);
    };
    const removed: Array<Pick<FileRecord, 'path' | 'language'>> = [];
    const trackedNeedingContent = new Map<string, { file: FileRecord; stat: fs.Stats }>();
    const wipedPaths: string[] = [];
    let explicitScope: { directories: string[]; exclude: Ignore | null } | undefined;
    const planTracked = (tracked: FileRecord): TrackedPathCheck<string> => {
      const filePath = tracked.path;
      if (!local && !isScoped && !replayPaths?.has(filePath) && needsZeroNodeRepair(tracked)) {
        // Repair listed wipes as adds, and leave scoped sync's repair policy
        // alone. Do not mutate the inventory until the root was rechecked.
        return { kind: 'wipe' };
      }
      const listed = untrackedDiscovered.delete(filePath);
      if (pathCoveredBy(skippedSymlinks, filePath)) return { kind: 'skipped' };
      if (local && pathCoveredBy(failedDiscoveryPaths, filePath)) return { kind: 'uncovered' };
      if (!listed) {
        if (isScoped) {
          return { kind: 'excluded' }; // scoped candidates were filtered by policy, not by I/O
        }
        explicitScope ??= { directories: loadScanDirectories(this.rootDir), exclude: loadExcludeMatcher(this.rootDir) };
        if (!matchesScanDirectories(filePath, explicitScope.directories) || explicitScope.exclude?.ignores(filePath)) {
          return { kind: 'excluded' };
        }
        if (pathCoveredBy(failedDiscoveryPaths, filePath)) {
          return { kind: 'uncovered' };
        }
      }
      return { kind: 'probe', listed, probe: path.join(this.rootDir, filePath) };
    };
    const applyTracked = (tracked: FileRecord, check: TrackedPathCheck<SyncPathObservation | null>): void => {
      const filePath = tracked.path;
      if (check.kind !== 'probe') {
        if (check.kind === 'wipe') wipedPaths.push(filePath);
        else if (check.kind === 'uncovered') failedFilePaths.push(filePath);
        else if (check.kind === 'excluded') removed.push({ path: filePath, language: tracked.language });
        return;
      }
      const { listed, probe: observation } = check;
      if (observation === null) return;
      if (observation.kind === 'unknown') {
        recordUnstattable(filePath, observation.error);
      } else if (observation.kind === 'absent' || !listed) {
        // Preserve the scan's other scope rules (e.g. nested gitignore).
        // Unreported omissions are not covered by the discovery-failure guard.
        removed.push({ path: filePath, language: tracked.language });
      } else {
        const { size, mtimeMs } = observation.stat;
        // An older engine may have stored a grammar failure without a parse
        // (#2335). Retry it even if both the stat and hash still match.
        if (registration?.retry || policy.verifyContent || replayPaths?.has(filePath) || hintedPaths?.has(filePath) || size !== tracked.size ||
            (local && needsZeroNodeRepair(tracked)) ||
            Math.floor(mtimeMs) !== Math.floor(tracked.modifiedAt) || retryStoredErrors(tracked)) {
          trackedNeedingContent.set(filePath, { file: tracked, stat: observation.stat });
        } else if (hasUnrecoveredError(tracked)) {
          failedFilePaths.push(filePath);
        }
      }
    };
    const observeTracked = async (probe: string): Promise<SyncPathObservation | null> => {
      if (!localScan) return observeSyncPathAsync(probe);
      try {
        const target = localTargetPath(probe, localScan);
        return target === null ? null : await observeSyncPathAsync(target);
      } catch (error) {
        return syncPathStatError(error);
      }
    };
    for (const page of inventory) {
      if (isScoped) {
        for (const tracked of page) {
          reportCurrentFile(tracked.path);
          if (++reconcileChecks % SYNC_RECONCILE_YIELD_INTERVAL === 0) {
            await new Promise<void>((resolve) => setImmediate(resolve));
          }
          const check = planTracked(tracked);
          applyTracked(tracked, check.kind === 'probe' ? { ...check, probe: observeSyncPath(check.probe) } : check);
        }
        continue;
      }
      for (let offset = 0; offset < page.length; offset += FULL_SYNC_STAT_CONCURRENCY) {
        const batch = page.slice(offset, offset + FULL_SYNC_STAT_CONCURRENCY);
        reconcileChecks += batch.length;
        if (reconcileChecks % SYNC_RECONCILE_YIELD_INTERVAL < batch.length) {
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
        const planned = batch.map((tracked) => {
          reportCurrentFile(tracked.path);
          return { tracked, check: planTracked(tracked) };
        });
        // Start at most one small batch of stats, and apply its decisions in
        // inventory order even when a slow stat finishes last.
        const observed = await Promise.all(planned.map(async ({ tracked, check }) => ({
          tracked,
          check: check.kind === 'probe' ? { ...check, probe: await observeTracked(check.probe) } : check,
        })));
        for (const { tracked, check } of observed) applyTracked(tracked, check);
      }
    }
    assertSameRoot();
    assertReconcileScope();
    for (const filePath of wipedPaths) this.queries.deleteFile(filePath);
    // The references other files make THROUGH the removed ones to files that
    // stay (a package `__init__.py` or an `index.ts` re-exporting what it
    // imports) go back to pending too: the cascade keeps their edges, and a
    // fresh index of the tree without these files binds them differently or
    // not at all. Before any of them is deleted, and for all of them at once.
    if (removed.length > 0 && importReader) {
      const tImporters = Date.now();
      const reopened = reopenReferencesThroughRemovedFiles(this.queries, importReader, removed);
      if (process.env.CODEGRAPH_SYNTH_TIMINGS) console.error(`[phase-timing] sync-removed-module-importers: ${Date.now() - tImporters}ms (${reopened} refs re-opened)`);
    }
    for (const tracked of removed) {
      removeTracked(tracked.path);
      if (++reconcileChecks % SYNC_RECONCILE_YIELD_INTERVAL === 0) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    }

    // Adds / modifications.
    for (const filePath of currentFiles) {
      reportCurrentFile(filePath);
      // Yield even when most paths are unchanged and take an early continue (#905).
      // Yield at the top of the body so the `continue` fast-paths below still hit it.
      if (++reconcileChecks % SYNC_RECONCILE_YIELD_INTERVAL === 0) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      let fullPath = path.join(this.rootDir, filePath);
      const candidate = trackedNeedingContent.get(filePath);
      const tracked = candidate?.file;
      if (!tracked && !untrackedDiscovered.has(filePath)) continue;
      if (localScan) {
        try {
          const target = localTargetPath(fullPath, localScan);
          if (target === null) continue;
          fullPath = target;
        } catch (error) {
          recordUnstattable(filePath, error);
          continue;
        }
      }
      if (registration && !registrationTargetAllowed(fullPath, registration, false)) {
        if (tracked) failedFilePaths.push(filePath);
        continue;
      }
      let observedStat = candidate?.stat;
      if (!tracked && (isScoped || retainedSourceBytes + SYNC_SOURCE_ENTRY_BYTES <= SYNC_SOURCE_CACHE_BYTES)) {
        const observation = observeSyncPath(fullPath);
        if (observation.kind === 'file') {
          observedStat = observation.stat;
        } else if (isScoped) {
          if (observation.kind === 'unknown') recordUnstattable(filePath, observation.error);
          continue;
        }
      }

      // Read + hash selected candidates to confirm a real content change.
      // (An oversize file hashes as its size stamp, unread — #1910.)
      let read: BoundedSource;
      let content: string | null;
      try {
        read = readBoundedSourceSync(fullPath);
        content = sourceOrStamp(filePath, read);
      } catch (error) {
        logDebug('Skipping unreadable file during sync', { filePath, error: String(error) });
        failedFilePaths.push(filePath);
        continue;
      }
      // Not source after all — an MPEG transport stream named `.ts` (#1910):
      // a new one is ignored, a tracked file that became one is removed.
      if (content === null) {
        if (tracked) {
          assertSameRoot();
          if (importReader) reopenReferencesThroughRemovedFiles(this.queries, importReader, [tracked]);
          removeTracked(filePath);
        }
        continue;
      }
      const contentHash = hashContent(content);

      if (!tracked || registration?.retry || replayPaths?.has(filePath) || (local && needsZeroNodeRepair(tracked)) ||
          tracked.contentHash !== contentHash || retryStoredErrors(tracked)) {
        onFileChange?.(filePath, content);
        filesToIndex.push(filePath);
        changedFilePaths.push(filePath);
        if (!tracked) {
          addedFilePaths.push(filePath);
          filesAdded++;
        } else {
          if (registration?.retry) addedFilePaths.push(filePath);
          else if (tracked.nodeCount === 0 && (tracked.errors?.length ?? 0) > 0) indexedFromSkip.push(filePath);
          filesModified++;
        }
        // Charge two bytes per UTF-16 code unit plus record overhead. Compare
        // the pre-read path stat with the ending descriptor stat so an edit
        // during the read cannot qualify a stale or mixed string for reuse.
        const retainedBytes = content.length * 2 + SYNC_SOURCE_ENTRY_BYTES;
        if (retainedSourceBytes + retainedBytes <= SYNC_SOURCE_CACHE_BYTES && observedStat &&
            read.bytes?.length === read.stats.size && sameSourceStat(observedStat, read.stats)) {
          sourceSnapshots.set(filePath, { content, stats: read.stats, contentHash });
          retainedSourceBytes += retainedBytes;
        }
      } else if (hasUnrecoveredError(tracked)) {
        failedFilePaths.push(filePath);
      } else if (candidate && stableTouch(tracked, candidate.stat, read)) {
        this.queries.advanceFileModifiedAt(tracked, read.stats.mtimeMs);
      }
    }

    // Sampled here — after the add/modify classification, before any file is
    // re-extracted — because `storeExtractionResult` deletes a file's nodes
    // before inserting the new ones, so this is the last point the pre-edit
    // definition set is readable (CG-33).
    if (filesToIndex.length > 0) {
      for (const pair of this.queries.getNodeNamePairsByFiles(filesToIndex)) pairsBefore.add(pair);
    }
    // The `export … from` statements of each file, before the store replaces
    // its import nodes (#2978).
    const reExportsBefore = filesToIndex.length > 0 ? this.queries.getReExportStatementsByFiles(filesToIndex) : new Set<string>();

    // The frameworks every file below is extracted with, current (#2516).
    if (addedFilePaths.length > 0 || removedFilePaths.length > 0 || replayPaths?.size) this.detectionFileListChanged = true;
    const tDetect = Date.now();
    let detectedFrameworks = recoveryFrameworks;
    if (local) {
      // Frozen names avoid framework discovery reading changed evidence outside
      // this subtree. The caller schedules these files for full re-extraction.
      for (const file of filesToIndex) this.detectionReads.delete(file);
      for (const file of removedFilePaths) this.detectionReads.delete(file);
    } else if (filesToIndex.length > 0 && !recoveryFrameworks) {
      if (registration) {
        this.detectedFrameworkNames = null;
        detectedFrameworks = this.ensureDetectedFrameworks(currentFiles, { scan: registration, knownFrameworks: registration.knownFrameworks });
      } else {
        detectedFrameworks = this.refreshFrameworkDetection(isScoped ? null : currentFiles, filesToIndex, addedFilePaths, removedFilePaths);
      }
    }
    if (process.env.CODEGRAPH_SYNTH_TIMINGS && filesToIndex.length > 0) {
      console.error(`[phase-timing] sync-framework-detect: ${Date.now() - tDetect}ms (${detectedFrameworks ? 'detected again' : 'unchanged'})`);
    }

    const overrides = recoveryOverrides ?? (filesToIndex.length > 0 ? loadExtensionOverrides(this.rootDir) : {});
    const localFrameworks = local ? [...local.knownFrameworks] : undefined;
    const languages = preloadLanguagesForFiles(filesToIndex, overrides, local ? undefined : this.rootDir);
    if (languages.length > 0) await loadGrammarsForLanguages(languages);

    // All writes still run in reconcile order. The optional worker path can
    // only speculate over the already bounded stable snapshots, not read disk.
    const total = filesToIndex.length;
    let processed = 0;
    let workerResultsUsed = 0;
    const storeChanged = async (filePath: string, parsed?: SyncPreparedParse): Promise<void> => {
      onProgress?.({
        phase: 'parsing',
        current: ++processed,
        total,
        currentFile: filePath,
      });
      // Grammar/worker waits and the progress callback may have outlived the
      // original checkout. Recheck before resolving paths or mutating the index.
      assertSameRoot();
      assertReconcileScope();
      if (registration && !registrationTargetAllowed(path.join(this.rootDir, filePath), registration, false)) {
        failedFilePaths.push(filePath);
        return;
      }
      let safeFullPath: string | undefined;
      if (localScan) {
        try {
          const target = localTargetPath(path.join(this.rootDir, filePath), localScan);
          if (target === null) return;
          safeFullPath = target;
        } catch (error) {
          recordUnstattable(filePath, error);
          return;
        }
      }

      const snapshot = sourceSnapshots.get(filePath);
      if (snapshot) sourceSnapshots.delete(filePath);
      const previous = trackedNeedingContent.get(filePath)?.file;
      const result = await this.indexSourceFile(filePath, {
        snapshot, parsed, overrides: recoveryOverrides, assertSameRoot, safeFullPath, frameworkNames: localFrameworks,
        localShopify: localScan && localShopifyJson(filePath, localScan),
        forceReplace: replayPaths?.has(filePath) || (!!local && !!previous && needsZeroNodeRepair(previous)),
      });
      if (parsed?.result === result) workerResultsUsed++;
      const stillErrored = hasUnrecoveredError(trackedNeedingContent.get(filePath)?.file) &&
        hasUnrecoveredError(this.queries.getFileByPath(filePath));
      if (stillErrored || result.errors.some(interruptedInputs ? blocksInterruptedRecovery : (e) => e.severity === 'error')) {
        failedFilePaths.push(filePath);
      }
      if (!hasGrammarLoadFailure(result.errors)) nodesUpdated += result.nodes.length; // else nothing was stored (#2335)

      const pause = backpressure?.();
      if (pause) await pause;
    };
    const requestedWorkers = Number(process.env.CODEGRAPH_SYNC_PARSE_WORKERS);
    const workerCount = Number.isInteger(requestedWorkers) && requestedWorkers >= 2
      ? Math.min(requestedWorkers, os.availableParallelism(), 4) : 0;
    const workerScriptPath = path.join(__dirname, 'parse-worker.js');
    if (workerCount >= 2 && sourceSnapshots.size >= 2 && fs.existsSync(workerScriptPath)) {
      const started = Date.now();
      const pool = new ParseWorkerPool({
        languages,
        size: workerCount,
        workerScriptPath,
        expectedParses: sourceSnapshots.size,
        grammarBuffers: await readGrammarWasmBytes(languages),
        recycleInterval: WORKER_RECYCLE_INTERVAL,
        parseTimeoutMs: PARSE_TIMEOUT_MS,
      });
      pool.prewarm();
      try {
        const prepare = async (filePath: string) => {
          const snapshot = sourceSnapshots.get(filePath);
          if (!snapshot) return { filePath };
          const { content } = snapshot;
          const language = localScan && localShopifyJson(filePath, localScan) ? 'liquid' :
            detectLanguage(filePath, content, overrides, local ? undefined : this.rootDir);
          if (!isLanguageSupported(language)) return { filePath };
          const frameworkNames = localFrameworks ?? this.frameworksForFile(filePath, this.ensureDetectedFrameworks());
          try {
            const raw = await pool.requestParse({ filePath, content, language, frameworkNames });
            const result = materializeKernelResult(raw, filePath, language);
            if (result.errors.some((e) => e.severity === 'error')) return { filePath };
            return { filePath, parsed: { language, frameworkNames, result } };
          } catch {
            // A failed worker must not change the normal sync parser's result.
            return { filePath };
          }
        };
        for await (const { filePath, parsed } of readAheadInOrder(filesToIndex, prepare, { maxReads: workerCount * 2 })) {
          await storeChanged(filePath, parsed);
        }
      } finally {
        await pool.destroy();
      }
      if (process.env.CODEGRAPH_SYNTH_TIMINGS) {
        console.error(`[phase-timing] sync-parse-workers: ${Date.now() - started}ms (${workerResultsUsed}/${total} reused)`);
      }
    } else {
      for (const filePath of filesToIndex) await storeChanged(filePath);
    }

    for (const filePath of indexedFromSkip) {
      if ((this.queries.getFileByPath(filePath)?.nodeCount ?? 0) > 0) addedFilePaths.push(filePath);
    }

    // Names whose definition set this sync changed: a `file\0name` pair present
    // before but not after (removed/renamed away) or after but not before
    // (added). A pair on both sides is untouched as far as resolution's
    // candidate set is concerned — only its node id moved, which
    // reattachCrossFileEdges already follows — so an edit that only changes
    // bodies yields an empty delta and no downstream rebind work (CG-33).
    //
    // Compared per FILE, not as one name set over the whole batch: a commit
    // that adds `collect` to a new file while an unrelated changed file already
    // defined `collect` must still flag the name, and a bare name set cancels
    // exactly that case out. That miss left the largest residual class in the
    // first measurement of this fix.
    const pairsAfter = this.queries.getNodeNamePairsByFiles(filesToIndex);
    const deltaNames = new Set<string>();
    const nameOf = (pair: string) => pair.slice(pair.indexOf('\0') + 1);
    for (const pair of pairsBefore) if (!pairsAfter.has(pair)) deltaNames.add(nameOf(pair));
    for (const pair of pairsAfter) if (!pairsBefore.has(pair)) deltaNames.add(nameOf(pair));
    const definitionDelta = [...deltaNames];

    // Modified ES modules whose `export … from` statements changed (#2978): a
    // re-export retargeted, removed or passing other names on changes what
    // their importers bind, which no definition delta records. A plain import
    // edit passes nothing on. An added module's importers are read by the
    // added-files pass.
    const reExportsChanged: string[] = [];
    if (filesToIndex.length > 0) {
      const reExportsAfter = this.queries.getReExportStatementsByFiles(filesToIndex);
      const fileOf = (pair: string) => pair.slice(0, pair.indexOf('\0'));
      const changed = new Set<string>();
      for (const pair of reExportsBefore) if (!reExportsAfter.has(pair)) changed.add(fileOf(pair));
      for (const pair of reExportsAfter) if (!reExportsBefore.has(pair)) changed.add(fileOf(pair));
      const added = new Set(addedFilePaths);
      for (const filePath of changed) {
        if (added.has(filePath)) continue;
        const record = this.queries.getFileByPath(filePath);
        if (record && RE_EXPORTING_LANGUAGES.has(record.language)) reExportsChanged.push(filePath);
      }
    }

    if (!isScoped && !narrowScan) {
      const verified = failedFilePaths.length === 0 && failedDiscoveryPaths.size === 0 && this.scopeFingerprint() === scopeFingerprint;
      this.queries.setMetadata('indexed_scope_config', verified ? scopeFingerprint : '');
    }

    return {
      filesChecked,
      filesAdded,
      filesModified,
      filesRemoved,
      nodesUpdated,
      durationMs: Date.now() - startTime,
      changedFilePaths: changedFilePaths.length > 0 ? changedFilePaths : undefined,
      ...(addedFilePaths.length > 0 ? { addedFilePaths } : {}),
      ...(failedFilePaths.length > 0 ? { failedFilePaths } : {}),
      ...(local && failedDiscoveryPaths.size > 0 ? { failedDiscoveryPaths: [...failedDiscoveryPaths] } : {}),
      definitionDelta: definitionDelta.length > 0 ? definitionDelta : undefined,
      ...(reExportsChanged.length > 0 ? { reExportsChangedFilePaths: reExportsChanged } : {}),
      ...(removedFilePaths.length > 0 ? { removedFilePaths } : {}),
      ...(detectedFrameworks ? { detectedFrameworks } : {}),
    };
  }

  /** A registration's narrow scan cannot certify HEAD, sparse checkout, or dirty paths. */
  invalidateGitIndexState(): void {
    this.queries.setMetadata(INDEXED_AT_COMMIT_KEY, '');
    this.queries.setMetadata('indexed_dirty_paths', '');
  }

  /** What the last full scan's git listings said about the package manifests, once (see manifestEvidence). */
  takeManifestEvidence(): ManifestEvidence | null {
    const evidence = this.manifestEvidence;
    this.manifestEvidence = null;
    return evidence;
  }

  private indexedDirtyPaths(stamp: string | null): string[] | null {
    try {
      const state = JSON.parse(this.queries.getMetadata('indexed_dirty_paths') ?? 'null');
      if (!state || state.commit !== (stamp ?? '') || !Array.isArray(state.paths)) return null;
      if (!state.paths.every((p: unknown) => typeof p === 'string' && p.length > 0 &&
        !path.isAbsolute(p) && !p.split('/').includes('..'))) return null;
      return state.paths;
    } catch { return null; }
  }

  /** Capture before file reads. In-flight/failed full writes must not claim freshness. */
  beginGitIndexState(full: boolean): { head: string; stamp: string; dirty: string[] | null; sparse: string } {
    const head = getGitHeadSha(this.rootDir) ?? '';
    const stamp = this.queries.getMetadata(INDEXED_AT_COMMIT_KEY) ?? '';
    const prior = this.indexedDirtyPaths(stamp);
    const status = getGitChangedFiles(this.rootDir);
    const dirty = status ? [...new Set([
      ...(full ? [] : prior ?? []), ...status.added, ...status.modified, ...status.deleted,
    ])] : null;
    if (full || prior === null || dirty === null) {
      this.queries.setMetadata(INDEXED_AT_COMMIT_KEY, '');
      this.queries.setMetadata('indexed_dirty_paths', '');
    } else {
      // Scoped writes leave the commit alone and retain dirty paths before the
      // first write, so a crash cannot forget an indexed uncommitted edit.
      this.queries.setMetadata('indexed_dirty_paths', JSON.stringify({ commit: stamp, paths: dirty }));
    }
    return { head, stamp, dirty, sparse: full ? sparseCheckoutStamp(this.rootDir) : '' };
  }

  finishGitIndexState(snapshot: { head: string; stamp: string; dirty: string[] | null; sparse: string }, full: boolean, retries: string[] = []): void {
    const after = getGitChangedFiles(this.rootDir);
    if (!snapshot.dirty || !after) return;
    const commit = full ? snapshot.head : snapshot.stamp;
    const paths = [...new Set([...snapshot.dirty, ...after.added, ...after.modified, ...after.deleted, ...retries])].sort();
    // The embedded commit makes a torn pair fail closed: readers reject a dirty
    // set that doesn't match the separately stored commit. Write the set first.
    this.queries.setMetadata('indexed_dirty_paths', JSON.stringify({ commit, paths }));
    if (full) {
      this.queries.setMetadata(INDEXED_AT_COMMIT_KEY, commit);
      this.queries.setMetadata(INDEXED_SPARSE_CHECKOUT_KEY, snapshot.sparse);
    }
  }

  /**
   * The files `codegraph.json` `include` brings in that may have changed since
   * they were indexed. They are gitignored, and `git status` never reports an
   * ignored file, so the git fast path below saw no edit, addition or deletion
   * among them (#3086). The test is sync's own: an included file on disk is a
   * candidate when the index doesn't hold it or holds another size or mtime,
   * and an indexed file `include` covers is one when it's gone. So status
   * calls pending exactly what a sync would pick up, and the caller's hash
   * check decides as for any other candidate.
   */
  private includedFileChanges(): string[] {
    const include = loadIncludeMatcher(this.rootDir);
    if (!include) return [];
    const out: string[] = [];
    const onDisk = collectIncludedFilesForRoot(this.rootDir);
    for (const filePath of onDisk) {
      const tracked = this.queries.getFileByPath(filePath);
      if (!tracked) {
        out.push(filePath);
        continue;
      }
      try {
        const stats = fs.statSync(path.join(this.rootDir, filePath));
        if (stats.size !== tracked.size || Math.floor(stats.mtimeMs) !== Math.floor(tracked.modifiedAt)) out.push(filePath);
      } catch {
        out.push(filePath);
      }
    }
    for (const filePath of this.queries.getAllFilePaths()) {
      if (!onDisk.has(filePath) && include.ignores(filePath) && !fs.existsSync(path.join(this.rootDir, filePath))) out.push(filePath);
    }
    return out;
  }

  /**
   * The files a change of the sparse checkout brought in or took away since the
   * last full index or sync: where the scan and the index disagree. Nothing git
   * reports can supply them, so this runs on a clean tree too. It costs a scan
   * only when the stamp moved; a scan lists files, and reads none.
   */
  private sparseCheckoutChanges(): string[] {
    const indexedAt = this.queries.getMetadata(INDEXED_SPARSE_CHECKOUT_KEY);
    if (indexedAt === null || indexedAt === sparseCheckoutStamp(this.rootDir)) return [];
    const scanned = new Set(scanDirectory(this.rootDir));
    const indexed = this.queries.getAllFilePaths();
    const known = new Set(indexed);
    return [...[...scanned].filter((file) => !known.has(file)), ...indexed.filter((file) => !scanned.has(file))];
  }

  /**
   * Get files that have changed since last index.
   * Uses git status as a fast path when available, falling back to full scan.
   */
  getChangedFiles(): { added: string[]; modified: string[]; removed: string[] } {
    // The commit this index was last brought up to date at. Absent on an index
    // built before stamping existed — getGitChangedFiles then declines the fast
    // path and the full scan below answers correctly, once, until a sync or a
    // full index writes the stamp. (#1829)
    let sinceCommit: string | null = null;
    try { sinceCommit = this.queries.getMetadata(INDEXED_AT_COMMIT_KEY) ?? null; } catch { /* advisory */ }
    const dirtyPaths = this.indexedDirtyPaths(sinceCommit);
    const scopeCurrent = this.queries.getMetadata('indexed_scope_config') === this.scopeFingerprint();
    const gitChanges = scopeCurrent && dirtyPaths !== null && canTrustGitFastPath(this.rootDir, sinceCommit)
      ? getGitChangedFiles(this.rootDir, sinceCommit)
      : null;

    if (gitChanges) {
      // === Git fast path ===
      const added: string[] = [];
      const modified: string[] = [];
      const removed: string[] = [];

      // Git supplies candidates, never the verdict. A committed deletion may
      // have been recreated locally; a previously indexed dirty path may have
      // vanished from git status after restore. Classify current disk vs DB once.
      const candidates = new Set([...gitChanges.deleted, ...gitChanges.modified, ...gitChanges.added, ...dirtyPaths!, ...this.sparseCheckoutChanges(), ...this.includedFileChanges()]);
      const scope = this.scopedSyncMatcher();
      const overrides = loadExtensionOverrides(this.rootDir);
      for (const filePath of candidates) {
        const tracked = this.queries.getFileByPath(filePath);
        const fullPath = path.join(this.rootDir, filePath);
        if (!isSourceFile(filePath, overrides, this.rootDir) || scope.ignores(filePath) || !fs.existsSync(fullPath)) {
          if (tracked) removed.push(filePath);
          continue;
        }
        let content: string | null;
        try { content = readSourceOrStamp(fullPath); }
        catch (error) {
          logDebug('Skipping unreadable file while detecting changes', { filePath, error: String(error) });
          continue;
        }
        // A `.ts` that is an MPEG transport stream is not source (#1910), so an
        // untracked clip is never pending and a tracked file that became one is gone.
        if (content === null) {
          if (tracked) removed.push(filePath);
          continue;
        }
        if (!tracked) added.push(filePath);
        else if (tracked.contentHash !== hashContent(content)) modified.push(filePath);
      }

      return { added, modified, removed };
    }

    // === Fallback: full scan (non-git project or git failure) ===
    const currentFiles = new Set(scanDirectory(this.rootDir));
    const trackedFiles = this.queries.getAllFiles();

    // Build Map for O(1) lookups
    const trackedMap = new Map<string, FileRecord>();
    for (const f of trackedFiles) {
      trackedMap.set(f.path, f);
    }

    const added: string[] = [];
    const modified: string[] = [];
    const removed: string[] = [];

    // Find removed files
    for (const tracked of trackedFiles) {
      reportCurrentFile(tracked.path);
      if (!currentFiles.has(tracked.path)) {
        removed.push(tracked.path);
      }
    }

    // Find added and modified files
    for (const filePath of currentFiles) {
      reportCurrentFile(filePath);
      const fullPath = path.join(this.rootDir, filePath);
      let content: string | null;
      try {
        content = readSourceOrStamp(fullPath);
      } catch (error) {
        logDebug('Skipping unreadable file while detecting changes', { filePath, error: String(error) });
        continue;
      }

      const tracked = trackedMap.get(filePath);
      // An MPEG transport stream named `.ts` (#1910) is not source.
      if (content === null) {
        if (tracked) removed.push(filePath);
        continue;
      }
      const contentHash = hashContent(content);

      if (!tracked) {
        added.push(filePath);
      } else if (tracked.contentHash !== contentHash) {
        modified.push(filePath);
      }
    }

    return { added, modified, removed };
  }
}

// Re-export useful types and functions
export { extractFromSource } from './tree-sitter';
export { detectLanguage, isSourceFile, isLanguageSupported, isGrammarLoaded, getSupportedLanguages, initGrammars, loadGrammarsForLanguages, loadAllGrammars } from './grammars';
