/**
 * `codegraph serve --mcp --no-telemetry` records nothing (#1908).
 *
 * Drives the real stdio server in isolation and alongside an already running,
 * opted-in daemon. Reads the local queues on exit; the endpoint cannot make a
 * network request. Unflagged calls serve as recording controls.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { spawn } from 'child_process';
import { once } from 'events';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { CodeGraph } from '../src';
import { WASM_RUNTIME_FLAGS } from '../src/extraction/wasm-runtime-flags';
import { Telemetry } from '../src/telemetry';
import { getWorkspaceConfigPath, loadWorkspaceConfig } from '../src/workspace-config';

const BIN = path.resolve(__dirname, '../dist/bin/codegraph.js');

function serverEnv(home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    // Both child kinds use the fixture as cwd. Keep its fallback Unix socket
    // relative so a long sandbox path cannot silently truncate it on bind.
    TMPDIR: '.',
    CODEGRAPH_NO_UPDATE_CHECK: '1',
    CODEGRAPH_MCP_TOOLS: 'explore,register',
    CODEGRAPH_TELEMETRY_ENDPOINT: 'about:blank',
    // The test CLI is built from a checkout, which ignores stored consent by default.
    CODEGRAPH_TELEMETRY: '1',
    CODEGRAPH_MCP_LOG_ATTACH: '1',
  };
  delete env.DO_NOT_TRACK;
  delete env.CODEGRAPH_NO_DAEMON;
  delete env.CODEGRAPH_DAEMON_INTERNAL;
  delete env.CODEGRAPH_DAEMON_HANDOVER;
  return env;
}

function serveArgs(project: string): string[] {
  return [BIN, 'serve', '--mcp', '--no-watch', '--path', project];
}

function readQueue(home: string): string {
  const queue = path.join(home, '.codegraph', 'telemetry-queue.jsonl');
  return fs.existsSync(queue) ? fs.readFileSync(queue, 'utf8') : '';
}

async function runOneToolCall(
  home: string,
  project: string,
  options: { args?: string[]; clientName?: string; sharedDaemon?: boolean; register?: string; env?: NodeJS.ProcessEnv; preload?: string; afterFirstCall?: () => void | Promise<void> } = {},
): Promise<{ answered: boolean; response: string; secondResponse: string; queue: string; stderr: string }> {
  const preload = options.preload ? ['--require', options.preload] : [];
  const child = spawn(process.execPath, [...WASM_RUNTIME_FLAGS, ...preload, ...serveArgs(project), ...(options.args ?? [])], {
    cwd: project,
    env: { ...serverEnv(home), ...(options.sharedDaemon ? {} : { CODEGRAPH_NO_DAEMON: '1' }), ...options.env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const exited = once(child, 'close');
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += String(chunk); });
  child.stdin.on('error', () => { /* child already exited */ });
  const timeout = setTimeout(() => child.kill(), 15_000).unref();
  let out = '';
  child.stdout.on('data', (chunk) => { out += chunk.toString('utf8'); });
  const response = (id: number) => out.split('\n').slice(0, -1).find(line => line.includes(`"id":${id},`)) ?? '';
  const waitForReply = (id: number) => new Promise<void>((resolve) => {
    function received(): void {
      if (!response(id)) return;
      child.stdout.off('data', received);
      resolve();
    }
    child.stdout.on('data', received);
  });
  const send = (msg: object) => child.stdin.write(JSON.stringify(msg) + '\n');
  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: options.clientName ?? 'test', version: '0' } } });
  send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  const tool = options.register === undefined
    ? { name: 'codegraph_explore', arguments: { query: 'greet' } }
    : { name: 'codegraph_register', arguments: { projectPath: options.register } };
  const call = (id: number) => {
    const replied = waitForReply(id);
    send({ jsonrpc: '2.0', id, method: 'tools/call', params: tool });
    return Promise.race([replied, exited]);
  };
  // A server that rejects the flag exits without answering; don't wait on it.
  try {
    await call(2);
    if (response(2) && options.afterFirstCall) {
      await options.afterFirstCall();
      await call(3);
    }
  } finally {
    child.stdin.end();
    try { await exited; } finally { clearTimeout(timeout); }
  }
  return { answered: response(2) !== '', response: response(2), secondResponse: response(3), queue: readQueue(home), stderr };
}

describe('serve --no-telemetry (#1908)', () => {
  let root: string;
  let project: string;

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-no-telemetry-'));
    project = path.join(root, 'project');
    fs.mkdirSync(path.join(project, 'src'), { recursive: true });
    fs.writeFileSync(path.join(project, 'src', 'a.ts'), 'export function greet() { return 1; }\n');
    const cg = await CodeGraph.init(project, { index: true });
    cg.close();
    // Test registration against a real scope that does not already cover ".".
    fs.writeFileSync(getWorkspaceConfigPath(project), 'directories: [src]\nbackground: { enabled: false }\n');
  });

  afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function optedInHome(name: string): string {
    const home = path.join(root, name);
    fs.mkdirSync(path.join(home, '.codegraph'), { recursive: true });
    fs.writeFileSync(
      path.join(home, '.codegraph', 'telemetry.json'),
      JSON.stringify({
        enabled: true,
        machine_id: 'test-machine',
        consent_source: 'cli',
        first_run_notice_shown: true,
        updated_at: new Date().toISOString(),
      }),
    );
    return home;
  }

  it('queues the tool call without the flag (control)', async () => {
    const run = await runOneToolCall(optedInHome('home-on'), project);
    expect(run.answered).toBe(true);
    expect(run.queue).toContain('codegraph_explore');
  }, 60_000);

  it('queues nothing with --no-telemetry', async () => {
    const run = await runOneToolCall(optedInHome('home-off'), project, { args: ['--no-telemetry'] });
    expect(run.answered).toBe(true);
    expect(run.queue).toBe('');
  }, 60_000);

  it('creates no consent identity with --no-telemetry even when the environment enables it', async () => {
    const home = path.join(root, 'home-fresh');
    fs.mkdirSync(home);
    const run = await runOneToolCall(home, project, { args: ['--no-telemetry'] });
    expect(run.answered).toBe(true);
    expect(run.queue).toBe('');
    expect(fs.existsSync(path.join(home, '.codegraph', 'telemetry.json'))).toBe(false);
  }, 60_000);

  it('can register locally without starting a shared daemon or creating a telemetry identity', async () => {
    const home = path.join(root, 'home-no-daemon');
    const register = 'registered-locally';
    fs.mkdirSync(home);
    fs.mkdirSync(path.join(project, register));
    const run = await runOneToolCall(home, project, { args: ['--no-telemetry'], sharedDaemon: true, register });
    expect(run.answered).toBe(true);
    expect(loadWorkspaceConfig(project)?.directories).toContain(register);
    expect(fs.existsSync(path.join(project, '.codegraph', 'daemon.pid'))).toBe(false);
    expect(fs.existsSync(path.join(home, '.codegraph', 'telemetry.json'))).toBe(false);
    expect(run.queue).toBe('');
  }, 60_000);

  it('keeps shell-only consent local when a later default-off launcher reuses its daemon', async () => {
    const home = path.join(root, 'home-env-only');
    fs.mkdirSync(home);
    const preload = path.join(home, 'daemon-exit.cjs');
    const daemonExited = path.join(home, 'daemon-exited');
    const telemetry = path.resolve(__dirname, '../dist/telemetry');
    // Let the real detached daemon exit by itself on every platform; mark
    // the queue readable only after its synchronous persistence has run.
    fs.writeFileSync(preload, `if (process.env.CODEGRAPH_DAEMON_INTERNAL === '1') {
      process.once('exit', () => {
        require(${JSON.stringify(telemetry)}).getTelemetry().persistSync();
        require('node:fs').writeFileSync(${JSON.stringify(daemonExited)}, '');
      });
    }\n`);
    const first = await runOneToolCall(home, project, {
      sharedDaemon: true, clientName: 'initial-shell-opt-in', preload,
      env: { CODEGRAPH_DAEMON_IDLE_TIMEOUT_MS: '5000' },
    });
    const second = await runOneToolCall(home, project, {
      sharedDaemon: true, clientName: 'later-shell-default-off',
      env: { CODEGRAPH_TELEMETRY: undefined, DO_NOT_TRACK: 'false' },
    });
    await vi.waitFor(() => expect(fs.existsSync(daemonExited)).toBe(true), { timeout: 15_000 });
    expect(first.response).toContain('greet');
    expect(second.response).toContain('greet');
    const daemon = first.stderr.match(/Attached to shared daemon.*pid (\d+),/)?.[1];
    expect(daemon).toBeDefined();
    expect(second.stderr).toMatch(new RegExp(`Attached to shared daemon.*pid ${daemon},`));
    const queue = readQueue(home);
    expect(first.queue).toContain('"cn":"initial-shell-opt-in"');
    const recorded = queue.split('\n').filter(line => line.includes('"cn":"initial-shell-opt-in"'));
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toContain('"c":1');
    expect(queue).not.toContain('"cn":"later-shell-default-off"');
  }, 60_000);

  it.each(['current', 'legacy', 'inherited-env'])('honors launcher consent with a prewarmed opted-in %s daemon', async variant => {
    const home = optedInHome(`home-daemon-${variant}`);
    const preload = path.join(home, 'daemon-fixture.cjs');
    const register = `registered-${variant}`;
    fs.mkdirSync(path.join(project, register));
    const sourceMarkers = ['.git', 'tsconfig.json'].map(marker => path.resolve(__dirname, '..', marker));
    // Windows child.kill() cannot request a graceful SIGTERM. Let the daemon
    // run its real shutdown path and persist its queue on exit on every platform.
    fs.writeFileSync(preload, `process.on('message', (message) => {
      if (message === 'shutdown') process.emit('SIGTERM');
    });
    // Exercise saved consent with a release layout; hide only source markers.
    const fs = require('node:fs');
    const exists = fs.existsSync;
    fs.existsSync = (file) => !${JSON.stringify(sourceMarkers)}.includes(file) && exists(file);
` + (variant === 'legacy' ? `
      // Simulate the same authenticated daemon binary before the optional
      // capability was advertised. Only its initial wire hello is changed.
      const { Socket } = require('node:net');
      const write = Socket.prototype.write;
      Socket.prototype.write = function (chunk, ...rest) {
        if (typeof chunk === 'string' && chunk.startsWith('{"codegraph":')) {
          const hello = JSON.parse(chunk);
          delete hello.sessionTelemetryOptOut;
          chunk = JSON.stringify(hello) + '\\n';
        }
        return write.call(this, chunk, ...rest);
      };
    ` : ''));
    const daemon = spawn(process.execPath, [...WASM_RUNTIME_FLAGS, '--require', preload, ...serveArgs(project)], {
      cwd: project,
      env: { ...serverEnv(home), CODEGRAPH_DAEMON_INTERNAL: '1', CODEGRAPH_TELEMETRY: variant === 'current' ? undefined : '1' },
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    });
    const closed = once(daemon, 'close');
    const timeout = setTimeout(() => daemon.kill(), 45_000).unref();
    let daemonLog = '';
    daemon.stderr?.on('data', chunk => { daemonLog += String(chunk); });
    try {
      await vi.waitFor(() => expect(daemonLog).toContain('[CodeGraph daemon] Listening on'), { timeout: 10_000 });
      const attached = new RegExp(`Attached to shared daemon.*pid ${daemon.pid},`);
      if (variant === 'inherited-env') {
        // Model the earlier same-version runtime: it supports a negotiated veto
        // but was launched with a process-wide env-on override and is still alive.
        const telemetry = new Telemetry({ dir: path.join(home, '.codegraph'), devBuild: false, env: {} });
        const live = await runOneToolCall(home, project, {
          sharedDaemon: true, clientName: 'revoked-live-session', preload,
          env: { CODEGRAPH_TELEMETRY: undefined },
          afterFirstCall: () => telemetry.setEnabled(false, 'cli'),
        });
        expect(live.stderr).toMatch(attached);
        expect(live.response).toContain('greet');
        expect(live.secondResponse).toContain('greet');
      } else {
        const runControl = (afterFirstCall?: () => Promise<void>) => runOneToolCall(home, project, {
          clientName: 'daemon-telemetry-control', sharedDaemon: true, preload,
          env: { CODEGRAPH_TELEMETRY: undefined, DO_NOT_TRACK: 'false' },
          afterFirstCall,
        });
        const runFlagged = (afterFirstCall?: () => Promise<void>) => runOneToolCall(home, project, {
          args: ['--no-telemetry'], clientName: 'daemon-telemetry-veto', sharedDaemon: true,
          afterFirstCall,
        });
        // Keep both current-daemon sessions alive until each has received its
        // first reply. Their second calls prove the veto stays per connection
        // while the opted-in session continues recording. Bound a failed peer
        // at the barrier so fixture cleanup can still terminate both children.
        let atBarrier = 0;
        const meet = async () => {
          atBarrier++;
          await vi.waitFor(() => expect(atBarrier).toBe(2), { timeout: 10_000 });
        };
        const [control, flagged] = variant === 'current'
          ? await Promise.all([runControl(meet), runFlagged(meet)])
          : [await runControl(), await runFlagged()];
        expect(control.response).toContain('greet');
        expect(control.queue).toContain('"cn":"daemon-telemetry-control"');
        expect(flagged.response).toContain('greet');
        if (variant === 'current') {
          expect(control.secondResponse).toContain('greet');
          expect(flagged.secondResponse).toContain('greet');
          const recorded = readQueue(home).trim().split('\n').map(line => JSON.parse(line))
            .filter(line => line.cn === 'daemon-telemetry-control' && line.n === 'codegraph_explore');
          expect(recorded).toHaveLength(1);
          expect(recorded[0]).toMatchObject({ c: 2, e: 0 });
        }

        const byEnvironment = await runOneToolCall(home, project, {
          clientName: 'daemon-telemetry-env-veto', sharedDaemon: true,
          env: { CODEGRAPH_TELEMETRY: '0' },
        });
        const byDoNotTrack = await runOneToolCall(home, project, {
          clientName: 'daemon-telemetry-dnt-veto', sharedDaemon: true,
          env: { DO_NOT_TRACK: '1', CODEGRAPH_TELEMETRY: '1' },
        });
        expect(byEnvironment.response).toContain('greet');
        expect(byDoNotTrack.response).toContain('greet');
        for (const client of [control, flagged, byEnvironment, byDoNotTrack]) {
          if (variant === 'current') expect(client.stderr).toMatch(attached);
          else expect(client.stderr).not.toMatch(attached);
        }

        const flaggedWrite = await runOneToolCall(home, project, {
          args: ['--no-telemetry'], clientName: 'daemon-telemetry-veto', sharedDaemon: true, register,
        });
        if (variant === 'current') {
          expect(flaggedWrite.stderr).toMatch(attached);
          expect(loadWorkspaceConfig(project)?.directories, flaggedWrite.response).toContain(register);
        } else {
          expect(flaggedWrite.response).toContain('read-only MCP engine');
          expect(loadWorkspaceConfig(project)?.directories ?? []).not.toContain(register);
        }
      }
    } finally {
      if (daemon.connected) daemon.send('shutdown');
      try {
        expect(await closed).toEqual([0, null]);
      } finally {
        clearTimeout(timeout);
      }
    }
    const queue = readQueue(home);
    if (variant === 'inherited-env') {
      expect(queue).not.toContain('"cn":"revoked-live-session"');
      expect(new Telemetry({ dir: path.join(home, '.codegraph'), devBuild: false, env: {} }).getStatus().machineId).toBeNull();
      return;
    }
    expect(queue).toContain('"n":"codegraph_explore"');
    expect(queue).toContain('"cn":"daemon-telemetry-control"');
    expect(queue).not.toContain('"cn":"daemon-telemetry-veto"');
    expect(queue).not.toContain('"cn":"daemon-telemetry-env-veto"');
    expect(queue).not.toContain('"cn":"daemon-telemetry-dnt-veto"');
  }, 60_000);
});
