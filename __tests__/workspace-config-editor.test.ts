import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as config from '../src/workspace-config';

let root: string;
let file: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-config-editor-'));
  file = config.getWorkspaceConfigPath(root);
});
afterEach(() => {
  config.clearWorkspaceConfigCache();
  fs.rmSync(root, { recursive: true, force: true });
});

function write(contents: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents);
}

describe('workspace config editor', () => {
  it('seeds an explicitly empty selection without replacing a later config', () => {
    expect(config.ensureWorkspaceConfig(root, [])).toBe(true);
    expect(config.hasExplicitScanDirectories(root)).toBe(true);
    expect(config.loadScanDirectories(root)).toEqual([]);
    expect(config.ensureWorkspaceConfig(root, ['../ignored'])).toBe(false);
    expect(config.loadScanDirectories(root)).toEqual([]);
  });

  it('validates initial roots before creating the YAML', () => {
    expect(() => config.ensureWorkspaceConfig(root, ['../outside'])).toThrow(/directories/);
    expect(fs.existsSync(file)).toBe(false);
  });

  it('uses the latest settings and retains unrelated settings and comments', () => {
    write('directories: [old]\n');
    config.loadWorkspaceConfig(root);
    write('# workspace note\ndirectories: [new]\nbackground:\n  intervalSeconds: 30 # keep interval\n');

    const result = config.editWorkspaceConfig(root, current => ({
      include: current.directories,
      background: { ...current.background, enabled: false },
    }));

    expect(result).toEqual({ directories: ['new'], include: ['new'], background: { enabled: false, intervalSeconds: 30 } });
    expect(config.loadWorkspaceConfig(root)).toEqual(result);
    expect(fs.readFileSync(file, 'utf8')).toContain('# workspace note');
    expect(fs.readFileSync(file, 'utf8')).toContain('intervalSeconds: 30 # keep interval');
  });

  it('replaces a top-level field and deletes own undefined properties', () => {
    write('directories: []\nbackground: { enabled: false, intervalSeconds: 30 }\n');
    expect(config.editWorkspaceConfig(root, () => ({ directories: undefined, background: { enabled: true } })))
      .toEqual({ background: { enabled: true } });
    expect(config.loadScanDirectories(root)).toEqual(['.']);
    expect(config.loadBackgroundConfig(root)).toEqual({ enabled: true, intervalSeconds: 600 });
  });

  it('does not write a null or equivalent patch', () => {
    const original = 'directories: ["src"] # keep formatting\n';
    write(original);
    const inode = fs.statSync(file).ino;
    expect(config.editWorkspaceConfig(root, () => null)).toEqual({ directories: ['src'] });
    expect(config.editWorkspaceConfig(root, () => ({ directories: ['./src/'] }))).toEqual({ directories: ['src'] });
    expect(fs.readFileSync(file, 'utf8')).toBe(original);
    expect(fs.statSync(file).ino).toBe(inode);
  });

  it('does not persist any change from a patch with an invalid candidate', () => {
    const original = 'directories: [src]\n';
    write(original);
    expect(() => config.editWorkspaceConfig(root, () => ({ directories: [], background: { intervalSeconds: -1 } })))
      .toThrow(/intervalSeconds/);
    expect(fs.readFileSync(file, 'utf8')).toBe(original);
    expect(fs.readdirSync(path.dirname(file))).toEqual([path.basename(file)]);
  });

  it('redacts malformed source and invalid patch values without changing the file', () => {
    const malformed = 'directories: [REDACT_ME';
    write(malformed);
    const edit = () => config.editWorkspaceConfig(root, () => ({ directories: [] }));
    expect(edit).toThrow(/invalid YAML syntax/);
    try { edit(); } catch (error) { expect(String(error)).not.toContain('REDACT_ME'); }
    expect(fs.readFileSync(file, 'utf8')).toBe(malformed);

    const original = 'directories: [src]\n';
    write(original);
    const invalid = () => config.editWorkspaceConfig(root, () => ({ directories: ['../REDACT_ME'] }));
    expect(invalid).toThrow(/relative directory path/);
    try { invalid(); } catch (error) { expect(String(error)).not.toContain('REDACT_ME'); }
    expect(fs.readFileSync(file, 'utf8')).toBe(original);
  });

  it('retains comments on existing directory entries when appending to their list', () => {
    write('directories:\n  - ./src/ # first-party sources\n');

    config.editWorkspaceConfig(root, current => ({ directories: [...(current.directories ?? []), 'tools'] }));

    expect(config.loadScanDirectories(root)).toEqual(['src', 'tools']);
    expect(fs.readFileSync(file, 'utf8')).toContain('./src/ # first-party sources');
  });

  it('does not overwrite a concurrent manual edit', () => {
    write('directories: [old]\n');

    expect(() => config.editWorkspaceConfig(root, () => {
      write('directories: [changed]\n');
      return { directories: [] };
    })).toThrow(/file changed during edit/);

    expect(config.loadScanDirectories(root)).toEqual(['changed']);
    expect(fs.readdirSync(path.dirname(file))).toEqual([path.basename(file)]);
  });

  it.each(['directories: [', ' '.repeat(1024 * 1024 + 1)])('refuses to edit malformed or oversized config (case %#)', raw => {
    write(raw);
    expect(() => config.editWorkspaceConfig(root, () => ({ directories: [] }))).toThrow(/Invalid workspace config/);
    expect(fs.readFileSync(file, 'utf8')).toBe(raw);
  });

  it('refuses a candidate that would exceed the file size limit', () => {
    write('directories: []\n');
    expect(() => config.editWorkspaceConfig(root, () => ({ include: ['a'.repeat(1024 * 1024)] })))
      .toThrow(/1 MiB/);
    expect(fs.readFileSync(file, 'utf8')).toBe('directories: []\n');
  });

  it.runIf(process.platform !== 'win32')('atomically replaces the private file in a symlinked data directory', () => {
    const data = path.join(root, 'data');
    fs.mkdirSync(data);
    fs.symlinkSync(data, path.dirname(file), 'dir');
    fs.writeFileSync(file, 'directories: [src]\n');
    const before = fs.statSync(file);

    config.editWorkspaceConfig(root, () => ({ directories: [] }));

    const after = fs.statSync(file);
    expect(after.ino).not.toBe(before.ino);
    expect(after.mode & 0o777).toBe(0o600);
    expect(fs.lstatSync(path.dirname(file)).isSymbolicLink()).toBe(true);
    expect(fs.readdirSync(data)).toEqual([path.basename(file)]);
    expect(config.loadScanDirectories(root)).toEqual([]);
  });

  it.runIf(process.platform !== 'win32')('refuses to replace a symlinked config file', () => {
    const target = path.join(root, 'other.yaml');
    fs.writeFileSync(target, 'directories: [kept]\n');
    fs.mkdirSync(path.dirname(file));
    fs.symlinkSync(target, file);

    expect(() => config.editWorkspaceConfig(root, () => ({ directories: [] }))).toThrow(/regular YAML file/);
    expect(fs.lstatSync(file).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(target, 'utf8')).toBe('directories: [kept]\n');
  });

  it.runIf(process.platform !== 'win32')('rejects a data-directory retarget during an edit', () => {
    const first = path.join(root, 'first');
    const second = path.join(root, 'second');
    fs.mkdirSync(first);
    fs.mkdirSync(second);
    fs.symlinkSync(first, path.dirname(file), 'dir');
    fs.writeFileSync(file, 'directories: [first]\n');

    expect(() => config.editWorkspaceConfig(root, () => {
      fs.unlinkSync(path.dirname(file));
      fs.symlinkSync(second, path.dirname(file), 'dir');
      return { directories: [] };
    })).toThrow(/data directory changed/);
    expect(fs.readFileSync(path.join(first, path.basename(file)), 'utf8')).toBe('directories: [first]\n');
    expect(fs.readdirSync(second)).toEqual([]);
  });
});
