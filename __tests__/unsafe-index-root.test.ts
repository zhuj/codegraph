import { describe, it, expect, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { unsafeIndexRootReason } from '../src/directory';

/**
 * Guard for #845: the installer / `init` / `index` must refuse the home
 * directory and filesystem roots, which would otherwise index the entire tree
 * (multi-GB index, watcher churn, pre-1.0 macOS fd exhaustion that crashed the
 * machine). The classic trigger was running the installer from `$HOME`.
 */
describe('unsafeIndexRootReason', () => {
  const tmpDirs: string[] = [];
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    for (const d of tmpDirs.splice(0)) {
      try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  });

  it('flags the home directory', () => {
    const reason = unsafeIndexRootReason(os.homedir());
    expect(reason).toBeTruthy();
    expect(reason).toContain('home');
  });

  it('flags a parent of the home directory (broader than home)', () => {
    // dirname(home) is either a parent of home or — for a root-level home like
    // `/root` — the filesystem root; both are unsafe.
    expect(unsafeIndexRootReason(path.dirname(os.homedir()))).toBeTruthy();
  });

  it.each(['short', 'long'])('rejects native-equivalent roots when HOME uses its %s spelling', (spelling) => {
    const temp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cg-home-alias-')));
    tmpDirs.push(temp);
    const longParent = path.join(temp, 'long-account-name');
    const shortParent = path.join(temp, 'LONGAC~1');
    const home = path.join(longParent, 'home');
    const shortHome = path.join(shortParent, 'home');
    fs.mkdirSync(home, { recursive: true });

    // Emulate the Windows 8.3 expansion on every test platform. The JS
    // realpath does not expand that alias; native realpath supplies its identity.
    const native = fs.realpathSync.native;
    vi.spyOn(fs.realpathSync, 'native').mockImplementation(((p: fs.PathLike, options?: unknown) => {
      const requested = String(p);
      const mapped = requested === shortParent || requested.startsWith(shortParent + path.sep)
        ? longParent + requested.slice(shortParent.length) : requested;
      return native(mapped, options as BufferEncoding);
    }) as typeof fs.realpathSync.native);
    vi.stubEnv('HOME', spelling === 'short' ? shortHome : home);
    vi.stubEnv('USERPROFILE', spelling === 'short' ? shortHome : home);

    expect(unsafeIndexRootReason(spelling === 'short' ? home : shortHome)).toBe('your home directory');
    expect(unsafeIndexRootReason(spelling === 'short' ? longParent : shortParent)).toBe('a parent of your home directory');
  });

  it('still refuses a link to HOME when the volume rejects native realpath', () => {
    const temp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cg-home-link-')));
    tmpDirs.push(temp);
    const home = path.join(temp, 'home');
    const alias = path.join(temp, 'home-alias');
    fs.mkdirSync(home);
    fs.symlinkSync(home, alias, 'junction');
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.spyOn(fs.realpathSync, 'native').mockImplementation(() => {
      throw Object.assign(new Error('Native realpath unavailable on this volume'), { code: 'EISDIR' });
    });

    expect(unsafeIndexRootReason(alias)).toBe('your home directory');
    expect(unsafeIndexRootReason(temp)).toBe('a parent of your home directory');
  });

  it.runIf(process.platform !== 'win32')('flags the POSIX filesystem root', () => {
    expect(unsafeIndexRootReason('/')).toContain('filesystem root');
  });

  it('allows a normal project directory', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-unsafe-'));
    tmpDirs.push(dir);
    expect(unsafeIndexRootReason(dir)).toBeNull();
    // …and a nested subdir of it.
    const nested = path.join(dir, 'packages', 'app');
    fs.mkdirSync(nested, { recursive: true });
    expect(unsafeIndexRootReason(nested)).toBeNull();
  });

  it('matches the home directory case-insensitively on macOS/Windows', () => {
    if (process.platform !== 'darwin' && process.platform !== 'win32') return;
    // The FS is case-insensitive there, so an upper-cased home path must still flag.
    expect(unsafeIndexRootReason(os.homedir().toUpperCase())).toBeTruthy();
  });
});
