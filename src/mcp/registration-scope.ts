import { realpathSync } from 'fs';
import { isAbsolute, resolve } from 'path';
import { canonicalProjectRoot, resolveWorkspaceRoot, unsafeIndexRootReason } from '../directory';
import { PathRefusalError } from '../errors';
import { validatePathWithinRoot, validateProjectPath } from '../utils';
import type { ToolResult } from './tools';

export const REGISTER_TOOL = 'codegraph_register';
/** Private proxy-to-daemon initialize param, never taken from client args. */
export const REGISTRATION_START = '_codegraphRegistrationStart';
export const REGISTRATION_DISABLED = `Tool ${REGISTER_TOOL} is disabled via CODEGRAPH_MCP_TOOLS`;

export function registrationError(text: string): ToolResult {
  return { content: [{ type: 'text', text }], isError: true };
}

export interface RegistrationScope {
  readonly startPath: string;
  readonly workspaceRoot: string;
}

function registrationDirectory(directory: string): string {
  const problem = validateProjectPath(directory);
  if (problem) throw new PathRefusalError(problem);
  let real: string;
  try {
    real = realpathSync.native(directory);
  } catch {
    throw new PathRefusalError(`Could not resolve directory: ${directory}`);
  }
  const unsafe = unsafeIndexRootReason(real);
  if (unsafe) throw new PathRefusalError(`Refusing to register ${unsafe}.`);
  return real;
}

/** The session selects a workspace before any tool arguments can target it. */
export function registrationScope(startPath: string, boundRoot?: string): RegistrationScope {
  const realStart = registrationDirectory(startPath);
  const workspaceRoot = registrationDirectory(resolveWorkspaceRoot(startPath));
  if (
    !validatePathWithinRoot(workspaceRoot, realStart) ||
    (boundRoot !== undefined && canonicalProjectRoot(workspaceRoot) !== canonicalProjectRoot(boundRoot)) ||
    canonicalProjectRoot(resolveWorkspaceRoot(realStart)) !== canonicalProjectRoot(workspaceRoot)
  ) {
    throw new PathRefusalError('Registration must stay within the selected CodeGraph workspace.');
  }
  return { startPath: realStart, workspaceRoot };
}

function tryRegistrationScope(startPath: string, boundRoot?: string): RegistrationScope | null {
  try {
    return registrationScope(startPath, boundRoot);
  } catch (error) {
    if (error instanceof PathRefusalError) return null;
    throw error;
  }
}

/** Client read hints can refine the starting directory but never change the write workspace. */
export function selectRegistrationScope(
  launchPath: string,
  clientPath: string | null,
  boundRoot?: string,
): RegistrationScope | null {
  const launch = tryRegistrationScope(launchPath, boundRoot);
  if (!launch || !clientPath) return launch;
  const client = tryRegistrationScope(clientPath, launch.workspaceRoot);
  if (!client) return null;
  return launch.startPath === launch.workspaceRoot ? client : launch;
}

export function registrationTarget(scope: RegistrationScope, input: unknown): string {
  if (input !== undefined && (typeof input !== 'string' || !input.trim() || input.length > 4096 || input.includes('\0'))) {
    throw new PathRefusalError('projectPath must be a nonempty directory path (up to 4096 characters).');
  }
  const requestedPath = typeof input === 'string'
    ? (isAbsolute(input) ? input : resolve(scope.workspaceRoot, input))
    : scope.startPath;
  const requested = registrationScope(requestedPath, scope.workspaceRoot);
  return requested.startPath;
}
