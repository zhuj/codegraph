import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { addIncludeIgnoredPatterns, clearProjectConfigCache } from '../src/project-config';
import { getWorkspaceConfigPath, loadWorkspaceConfig } from '../src/workspace-config';

let root: string;
let file: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-config-io-'));
  file = getWorkspaceConfigPath(root);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'directories: [src]\n');
});

afterEach(() => {
  clearProjectConfigCache();
  fs.rmSync(root, { recursive: true, force: true });
});

/** Isolate a regressed blocking FIFO open behind a real child-process deadline. */
function readAfterRace(setup: string): { config?: unknown; error?: string } {
  const code = `
    const fs = require('node:fs');
    const { execFileSync } = require('node:child_process');
    const file = ${JSON.stringify(file)};
    ${setup}
    try {
      const { loadWorkspaceConfig } = require(${JSON.stringify(path.resolve(__dirname, '../dist/workspace-config.js'))});
      process.stdout.write(JSON.stringify({ config: loadWorkspaceConfig(${JSON.stringify(root)}) }));
    } catch (error) {
      process.stdout.write(JSON.stringify({ error: error.message }));
    }
  `;
  return JSON.parse(execFileSync(process.execPath, ['-e', code], { encoding: 'utf8', timeout: 10_000 }));
}

describe('workspace config descriptor reads', () => {
  it('rejects a config that grows beyond the bound after the descriptor stat', () => {
    const result = readAfterRace(`
      const original = fs.fstatSync;
      const expected = fs.statSync(file);
      let grown = false;
      fs.fstatSync = function (...args) {
        const stat = original.apply(this, args);
        if (!grown && stat.dev === expected.dev && stat.ino === expected.ino) {
          grown = true;
          fs.appendFileSync(file, ' '.repeat(1024 * 1024));
        }
        return stat;
      };
    `);
    expect(result.error).toMatch(/1 MiB size limit/);
  });

  it.runIf(process.platform !== 'win32')('rejects a FIFO substituted after the initial stat without blocking', () => {
    const result = readAfterRace(`
      const original = fs.statSync;
      let replaced = false;
      fs.statSync = function (...args) {
        const stat = original.apply(this, args);
        if (args[0] === file && !replaced) {
          replaced = true;
          fs.unlinkSync(file);
          execFileSync('mkfifo', [file]);
        }
        return stat;
      };
    `);
    expect(result.error).toMatch(/regular YAML file/);
  });

  it.runIf(process.platform !== 'win32')('reads a linked regular config but refuses to edit through the file link', () => {
    const target = path.join(root, 'shared.yaml');
    const original = '# shared config\ndirectories: [src]\nincludeIgnored: [vendor/kept]\n';
    fs.writeFileSync(target, original);
    fs.unlinkSync(file);
    fs.symlinkSync(target, file);

    expect(loadWorkspaceConfig(root)?.directories).toEqual(['src']);
    expect(() => addIncludeIgnoredPatterns(root, ['vendor/new'])).toThrow(/regular YAML file/);
    expect(fs.lstatSync(file).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(target, 'utf8')).toBe(original);
  });
});
