import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WASM_RUNTIME_FLAGS } from '../src/extraction/wasm-runtime-flags';

const BIN = resolve(__dirname, '../dist/bin/codegraph.js');
const PREFIX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z /;

describe('CLI diagnostic timestamps', () => {
  let project: string;

  beforeEach(() => {
    project = mkdtempSync(join(tmpdir(), 'codegraph-cli-timestamps-'));
  });

  afterEach(() => rmSync(project, { recursive: true, force: true }));

  function run(args: string[], options: { timings?: boolean; terminal?: boolean } = {}) {
    const flags = process.versions.bun ? ['--no-env-file'] : WASM_RUNTIME_FLAGS;
    const preload = join(project, '.codegraph', 'test-tty.cjs');
    if (options.terminal) {
      writeFileSync(preload, "Object.defineProperty(process.stdout, 'isTTY', { value: true });\n");
    }
    const result = spawnSync(process.execPath, [...flags, ...(options.terminal ? ['--require', preload] : []), BIN, ...args], {
      cwd: project,
      encoding: 'utf8',
      timeout: 20_000,
      env: {
        ...process.env,
        CODEGRAPH_DIR: '.codegraph',
        CODEGRAPH_KERNEL: '0',
        CODEGRAPH_NO_UPDATE_CHECK: '1',
        CODEGRAPH_TELEMETRY: '0',
        CODEGRAPH_SYNTH_TIMINGS: options.timings ? 'all' : '',
        NO_COLOR: '1',
        NODE_NO_WARNINGS: '1',
      },
    });
    if (result.error) throw result.error;
    return result;
  }

  function initialize() {
    writeFileSync(join(project, 'example.ts'), 'export function first() { return 1; }\n');
    const init = run(['init', '--yes']);
    expect(init.status, init.stderr).toBe(0);
    writeFileSync(join(project, 'example.ts'), 'export function updated() { return 22; }\n');
  }

  it.each(['index', 'sync'])('prefixes both streams, including timing diagnostics, for %s --timestamps', (command) => {
    initialize();

    const result = run([command, '--timestamps'], { timings: true, terminal: true });

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).not.toBe('');
    expect(result.stderr).toMatch(/\[(?:phase|synth)-timing\]/);
    expect(result.stdout).toMatch(/^.* Parsing code\.\.\. \(100%\)$/m);
    expect(result.stdout).not.toMatch(/^.* Scanning files.*\d+%/m);
    if (command === 'index') {
      expect(result.stdout).toMatch(/ Linking dynamic dispatch.*\(100% of linking\)$/m);
      expect(result.stdout).not.toMatch(/ Linking dynamic dispatch.*\(\d+%\)/);
    }
    expect(result.stderr).not.toMatch(/\(\d+%\)/);
    for (const output of [result.stdout, result.stderr]) {
      expect(output).not.toMatch(/\r(?!\n)/);
      expect(output.endsWith('\n')).toBe(true);
      for (const line of output.slice(0, -1).split('\n')) expect(line).toMatch(PREFIX);
    }
  });

  it('labels weighted progress as overall linking in timestamped verbose index output', () => {
    initialize();

    const result = run(['index', '--verbose', '--timestamps'], { timings: true });

    expect(result.status, result.stderr).toBe(0);
    const linking = result.stdout.split('Phase: linking')[1]?.split('Phase: ')[0] ?? '';
    expect(linking).toMatch(/^\d{4}-.*\(100% of linking\)$/m);
    expect(linking).not.toMatch(/\(\d+%\)/);
  });

  it('leaves normal output unprefixed when no flag is passed', () => {
    initialize();

    const result = run(['index', '--verbose'], { timings: true });

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toMatch(/^\[\d+\.\d+s\] Phase:/m);
    expect(result.stderr).toMatch(/^\[(?:phase|synth)-timing\]/m);
  });

  it.each(['index', 'sync'])('does not add output for a successful quiet %s', (command) => {
    initialize();

    const result = run([command, '--quiet', '--timestamps']);

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe('');
    expect(result.stderr).toBe('');
  });
});
