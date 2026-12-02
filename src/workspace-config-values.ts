/** YAML parsing and validation shared by workspace config readers and editors. */
import * as path from 'path';
import { parseDocument, type Document } from 'yaml';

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

export const DEFAULT_BACKGROUND: BackgroundConfig = Object.freeze({ enabled: true, intervalSeconds: 600 });
export const MAX_CONFIG_BYTES = 1024 * 1024;
const MAX_INTERVAL_SECONDS = Math.floor(0x7fffffff / 1000);
export const KEYS = new Set(['directories', 'exclude', 'include', 'includeIgnored', 'deprioritize', 'extensions', 'background']);

export class WorkspaceConfigError extends Error {
  constructor(file: string, message: string) {
    super(`Invalid workspace config ${file}: ${message}`);
    this.name = 'WorkspaceConfigError';
  }
}

export function record(value: unknown): value is Record<string, unknown> {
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
      throw new WorkspaceConfigError(file, 'directories entries must be relative directory paths without ".." or glob patterns');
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

export function normalizeRelativeDirectory(entry: string): string {
  return path.posix.normalize(entry).replace(/\/$/, '') || '.';
}

export function parseConfigDocument(file: string, raw: string): Document {
  // Conversion warnings can contain raw mapping keys, too. Report only the
  // sanitized validation errors below, including for non-scalar YAML keys.
  try { return parseDocument(raw, { uniqueKeys: true, prettyErrors: false, logLevel: 'silent' }); }
  catch { throw new WorkspaceConfigError(file, 'invalid YAML syntax'); }
}

export function readDocumentConfig(file: string, doc: Document): WorkspaceConfig {
  try {
    // Keep diagnostics actionable without returning raw YAML to an MCP client.
    const issue = doc.errors[0];
    if (issue) throw new WorkspaceConfigError(file, `invalid YAML syntax (${issue.code})`);
    // Aliases are allowed but bounded, so a compact alias expansion cannot
    // turn a local config load into an unbounded allocation.
    return validateConfig(file, doc.toJS({ maxAliasCount: 100 }));
  } catch (error) {
    if (error instanceof WorkspaceConfigError) throw error;
    throw new WorkspaceConfigError(file, 'YAML values could not be expanded safely');
  }
}

export function validateConfig(file: string, parsed: unknown): WorkspaceConfig {
  if (parsed == null) return {};
  if (!record(parsed)) throw new WorkspaceConfigError(file, 'the document must be a mapping');
  for (const key of Object.keys(parsed)) {
    if (!KEYS.has(key)) throw new WorkspaceConfigError(file, 'unknown setting');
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
        throw new WorkspaceConfigError(file, 'unknown background setting');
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
