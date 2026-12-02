import { spawn } from 'child_process';
import { once } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createInterface } from 'readline';
import { pathToFileURL } from 'url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import CodeGraph from '../src';
import { isInitialized } from '../src/directory';
import { WASM_RUNTIME_FLAGS } from '../src/extraction/wasm-runtime-flags';
import { MCPEngine } from '../src/mcp/engine';
import { registrationScope } from '../src/mcp/registration-scope';
import { getStaticTools, ToolHandler } from '../src/mcp/tools';
import { getWorkspaceConfigPath, loadWorkspaceConfig } from '../src/workspace-config';

const BIN = path.resolve(__dirname, '../dist/bin/codegraph.js');
const REGISTER = 'codegraph_register';
const config = 'directories: []\nbackground: { enabled: false }\n';

interface Reply {
  id: number;
  result?: {
    tools?: Array<{ name: string; annotations?: object; inputSchema: { required?: string[] } }>;
    isError?: boolean;
    content?: Array<{ text: string }>;
  };
  error?: { message: string };
}

describe('explicit MCP workspace registration', () => {
  let base: string;
  const stopClients: Array<() => Promise<void>> = [];

  beforeEach(() => { base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cg-mcp-register-'))); });
  afterEach(async () => {
    try {
      while (stopClients.length) await stopClients.pop()?.();
    }
    finally {
      fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  function makeDir(relative: string): string {
    const dir = path.join(base, relative);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'entry.ts'), 'export function sampleEntry() {}');
    return dir;
  }

  function seed(root: string): void {
    CodeGraph.initSync(root).close();
    fs.writeFileSync(getWorkspaceConfigPath(root), config);
  }

  it('keeps default discovery unchanged and requires explicit opt-in at the handler', async () => {
    const handler = new ToolHandler(null);
    try {
      vi.stubEnv('CODEGRAPH_MCP_TOOLS', undefined);
      expect(handler.getTools().map(tool => tool.name)).toEqual(['codegraph_explore']);
      expect((await handler.execute(REGISTER, {})).content[0]?.text).toMatch(/disabled via CODEGRAPH_MCP_TOOLS/);
      vi.stubEnv('CODEGRAPH_MCP_TOOLS', ', ,');
      expect(getStaticTools().map(tool => tool.name)).not.toContain(REGISTER);
      expect((await handler.execute(REGISTER, {})).content[0]?.text).toMatch(/disabled via CODEGRAPH_MCP_TOOLS/);
      vi.stubEnv('CODEGRAPH_MCP_TOOLS', REGISTER);
      expect(handler.getTools().find(tool => tool.name === REGISTER)?.inputSchema.required).toContain('projectPath');
      expect((await handler.executeReadTool(REGISTER, {})).isError).toBe(true);
    } finally {
      vi.unstubAllEnvs();
      await handler.closeAll();
    }
  });

  it('refuses registration when workspace discovery changes before the writer starts', async () => {
    const root = makeDir('workspace');
    const nested = path.join(root, 'subtree');
    fs.mkdirSync(nested);
    const file = getWorkspaceConfigPath(root);
    const marker = path.dirname(file);
    const moved = path.join(base, 'saved-marker');
    fs.mkdirSync(marker);
    fs.writeFileSync(file, config);
    const engine = new MCPEngine({ watch: false });
    const scope = registrationScope(root);
    const writer = CodeGraph.registerWorkspaceDirectory.bind(CodeGraph);
    const beforeWriter = vi.spyOn(CodeGraph, 'registerWorkspaceDirectory').mockImplementationOnce((...args) => {
      fs.renameSync(marker, moved);
      return writer(...args);
    });
    vi.stubEnv('CODEGRAPH_MCP_TOOLS', REGISTER);
    try {
      const response = await engine.executeRegistration({ projectPath: 'subtree' }, scope);

      expect.soft(response.isError).toBe(true);
      expect.soft(response.content[0]?.text).toMatch(/workspace changed during registration/);
      expect.soft(fs.existsSync(path.dirname(getWorkspaceConfigPath(nested)))).toBe(false);
      expect(fs.readFileSync(path.join(moved, path.basename(file)), 'utf8')).toBe(config);
    } finally {
      beforeWriter.mockRestore();
      vi.unstubAllEnvs();
      await engine.stop();
    }
  });

  function start(cwd: string, opts: { allow?: string; args?: string[]; daemon?: boolean; proxy?: boolean } = {}) {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      // The fixtures stay below HOME even when TMPDIR itself lives under the
      // operator's real home. Do not adopt that home's per-user marker.
      HOME: base,
      USERPROFILE: base,
      CODEGRAPH_NO_DAEMON: opts.proxy ? '0' : '1',
      CODEGRAPH_DAEMON_INTERNAL: opts.daemon ? '1' : undefined,
      CODEGRAPH_MCP_LOG_ATTACH: '1',
      CODEGRAPH_NO_UPDATE_CHECK: '1',
      CODEGRAPH_NO_WATCH: '1',
      CODEGRAPH_NO_WATCHDOG: '1',
      CODEGRAPH_QUERY_POOL_SIZE: '1',
    };
    env.CODEGRAPH_MCP_TOOLS = opts.allow;
    const child = spawn(process.execPath, [...WASM_RUNTIME_FLAGS, ...(opts.args ?? [BIN, 'serve', '--mcp'])], {
      cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    });
    const lines = createInterface({ input: child.stdout });
    let stderr = '';
    let id = 0;
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
    stopClients.push(async () => {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, 'close');
        if (opts.daemon) child.kill();
        else child.stdin.end();
        const kill = setTimeout(() => child.kill('SIGKILL'), 5000);
        try { await exited; } finally { clearTimeout(kill); }
      }
      lines.close();
    });
    const request = (method: string, params?: object): Promise<Reply> => {
      const requestId = ++id;
      return new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
          lines.off('line', receive);
          reject(new Error(`No MCP reply for ${method}: ${stderr}`));
        }, 15_000);
        function receive(line: string): void {
          const reply: Reply = JSON.parse(line);
          if (reply.id !== requestId) return;
          clearTimeout(timeout);
          lines.off('line', receive);
          resolve(reply);
        }
        lines.on('line', receive);
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params }) + '\n');
      });
    };
    return {
      request,
      waitForLog: (pattern: RegExp) => new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => {
          child.stderr.off('data', check);
          reject(new Error(`Expected ${pattern}: ${stderr}`));
        }, 10_000);
        function check(): void {
          if (!pattern.test(stderr)) return;
          clearTimeout(timeout);
          child.stderr.off('data', check);
          resolve();
        }
        child.stderr.on('data', check);
        check();
      }),
      initialize: (root?: string) => request('initialize', {
        capabilities: {}, clientInfo: { name: 'registration-test', version: '1' },
        ...(root ? { rootUri: pathToFileURL(root).href } : {}),
      }),
      register: (projectPath?: string) => request('tools/call', {
        name: REGISTER, arguments: projectPath === undefined ? {} : { projectPath },
      }),
    };
  }

  it.each([undefined, 'explore', ', ,'])('does not advertise or accept hidden registration (allowlist %s)', async (allow) => {
    const root = makeDir('workspace');
    const client = start(root, { allow });
    await client.initialize();

    expect((await client.request('tools/list')).result?.tools?.map(tool => tool.name)).not.toContain(REGISTER);
    const reply = await client.register(root);
    expect(reply.result?.isError).toBe(true);
    expect(reply.result?.content?.[0]?.text).toMatch(/disabled via CODEGRAPH_MCP_TOOLS/);
    expect(isInitialized(root)).toBe(false);
  });

  it('initializes a fresh workspace only on explicit registration and then serves queries', async () => {
    const root = makeDir('workspace');
    const client = start(root, { allow: 'explore,register' });
    await client.initialize();
    const defs = (await client.request('tools/list')).result?.tools;
    expect(defs?.find(tool => tool.name === 'codegraph_explore')?.inputSchema.required).toContain('projectPath');
    expect(defs?.find(tool => tool.name === REGISTER)).toMatchObject({
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    });
    expect(defs?.find(tool => tool.name === REGISTER)?.inputSchema.required ?? []).not.toContain('projectPath');
    await client.request('tools/call', { name: 'codegraph_explore', arguments: { query: 'sampleEntry', projectPath: root } });
    expect(fs.existsSync(getWorkspaceConfigPath(root))).toBe(false);

    const response = await client.register();
    expect(response.error).toBeUndefined();
    expect(response.result?.isError).toBeUndefined();
    expect(isInitialized(root)).toBe(true);
    const queried = await client.request('tools/call', { name: 'codegraph_explore', arguments: { query: 'sampleEntry' } });
    expect(queried.result?.content?.[0]?.text).toContain('function sampleEntry');
  });

  it('enrolls an explicit directory in the selected workspace', async () => {
    const root = makeDir('workspace');
    const nested = makeDir('workspace/services/subtree');
    seed(root);
    const client = start(root, { allow: REGISTER });
    await client.initialize();

    const response = await client.register('services/subtree');
    expect(response.error).toBeUndefined();
    expect(response.result?.isError).toBeUndefined();
    expect(loadWorkspaceConfig(root)?.directories).toEqual(['services/subtree']);
    expect(isInitialized(nested)).toBe(false);
  });

  it('keeps an explicit nested launcher path for registration without enrolling at connect', async () => {
    const root = makeDir('workspace');
    const nested = makeDir('workspace/services/api');
    makeDir('workspace/services/web');
    seed(root);
    const client = start(base, { allow: 'explore,register', args: [BIN, 'serve', '--mcp', '--path', nested] });
    await client.initialize(root);
    await client.request('tools/list');
    expect(fs.readFileSync(getWorkspaceConfigPath(root), 'utf8')).toBe(config);

    const response = await client.register();
    expect(response.error).toBeUndefined();
    expect(response.result?.isError).toBeUndefined();
    expect(loadWorkspaceConfig(root)?.directories).toEqual(['services/api']);
    expect(isInitialized(nested)).toBe(false);
  });

  it('serves the handshake read workspace but refuses registration when the launch workspace differs', async () => {
    const launchRoot = makeDir('launch-workspace');
    const nested = makeDir('launch-workspace/services/api');
    const readRoot = makeDir('read-workspace');
    seed(launchRoot);
    seed(readRoot);
    const readConfig = 'directories: [.]\nbackground: { enabled: false }\n';
    fs.writeFileSync(getWorkspaceConfigPath(readRoot), readConfig);
    fs.writeFileSync(path.join(readRoot, 'entry.ts'), 'export function onlyInReadWorkspace() {}');
    const graph = CodeGraph.openSync(readRoot);
    try { await graph.indexFiles(['entry.ts']); }
    finally { graph.close(); }

    const client = start(nested, { allow: 'explore,register' });
    await client.initialize(readRoot);
    const read = await client.request('tools/call', {
      name: 'codegraph_explore', arguments: { query: 'onlyInReadWorkspace' },
    });
    expect(read.result?.content?.[0]?.text).toContain('function onlyInReadWorkspace');

    const attempts = [await client.register(), await client.register(nested), await client.register(readRoot)];
    expect.soft(attempts.map(reply => reply.result?.isError)).toEqual([true, true, true]);
    expect.soft(fs.readFileSync(getWorkspaceConfigPath(launchRoot), 'utf8')).toBe(config);
    expect(fs.readFileSync(getWorkspaceConfigPath(readRoot), 'utf8')).toBe(readConfig);
  });

  it('refuses unrelated, sensitive and physically escaping project paths', async () => {
    const root = makeDir('workspace');
    const outside = makeDir('outside');
    const ownWorkspace = makeDir('workspace/independent');
    seed(root);
    seed(ownWorkspace);
    const escape = path.join(root, 'link');
    fs.symlinkSync(outside, escape, 'junction');
    const client = start(root, { allow: 'register' });
    await client.initialize();

    const refusals = [
      [outside, /selected CodeGraph workspace/],
      [escape, /selected CodeGraph workspace/],
      [ownWorkspace, /selected CodeGraph workspace/],
      [base, /home directory/],
      [path.join(root, 'entry.ts'), /not a directory/],
      [path.join(root, 'missing'), /does not exist/],
    ] as const;
    for (const [target, reason] of refusals) {
      const reply = await client.register(target);
      expect(reply.result?.isError, target).toBe(true);
      expect(reply.result?.content?.[0]?.text, target).toMatch(reason);
    }
    expect(isInitialized(outside)).toBe(false);
    expect(fs.readFileSync(getWorkspaceConfigPath(root), 'utf8')).toBe(config);
    expect(fs.readFileSync(getWorkspaceConfigPath(ownWorkspace), 'utf8')).toBe(config);
  });

  it('refuses registration in the read-only proxy fallback', async () => {
    const root = makeDir('workspace');
    const nested = makeDir('workspace/services/api');
    seed(root);
    const script = `
      const { runLocalHandshakeProxy } = require(${JSON.stringify(path.resolve(__dirname, '../dist/mcp/proxy.js'))});
      const { MCPEngine } = require(${JSON.stringify(path.resolve(__dirname, '../dist/mcp/engine.js'))});
      runLocalHandshakeProxy({ root: ${JSON.stringify(root)}, getDaemonSocket: async () => null,
        makeEngine: () => new MCPEngine({ readOnly: true }) });
    `;
    const client = start(nested, { allow: 'register', args: ['-e', script] });
    await client.initialize();

    const response = await client.register(nested);
    expect(response.result?.isError).toBe(true);
    expect(response.result?.content?.[0]?.text).toMatch(/read.only/i);
    expect(fs.readFileSync(getWorkspaceConfigPath(root), 'utf8')).toBe(config);
  });

  it('preserves each proxy launch directory through a shared daemon rooted at the workspace', async () => {
    const root = makeDir('workspace');
    const first = makeDir('workspace/services/api');
    const second = makeDir('workspace/services/web');
    const outside = makeDir('outside');
    seed(root);
    const daemon = start(root, { allow: 'explore,register', daemon: true });
    await daemon.waitForLog(/Listening on/);

    const proxyOptions = { allow: 'explore,register', proxy: true };
    const clients = [start(first, proxyOptions), start(second, proxyOptions)] as const;
    for (const client of clients) {
      await client.initialize(root);
      await client.waitForLog(/Attached to shared daemon/);
    }
    expect(fs.readFileSync(getWorkspaceConfigPath(root), 'utf8')).toBe(config);

    for (const client of clients) {
      const response = await client.register();
      expect(response.error).toBeUndefined();
      expect(response.result?.isError).toBeUndefined();
    }
    expect(loadWorkspaceConfig(root)?.directories).toEqual(['services/api', 'services/web']);
    const escaped = await clients[0].register(outside);
    expect(escaped.result?.isError).toBe(true);
    expect(isInitialized(outside)).toBe(false);

    const hidden = start(first, { allow: ', ,', proxy: true });
    await hidden.initialize(root);
    await hidden.waitForLog(/Attached to shared daemon/);
    expect((await hidden.request('tools/list')).result?.tools?.map(tool => tool.name)).not.toContain(REGISTER);
    expect((await hidden.register(second)).result?.isError).toBe(true);
  });
});
