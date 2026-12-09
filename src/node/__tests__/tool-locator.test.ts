import { describe, expect, it, vi } from 'vitest';
import type { CommandResult, ExecHardenedOptions } from '../exec/exec-core';
import {
  CLAUDE_MIN_VERSION,
  RECOMMENDED_CLAUDE_VERSION,
  compareVersions,
  DOCKER_APP_BIN,
  parseVersion,
  ToolLocator,
  type FileStat,
  type ToolLocatorDeps,
} from '../tool-locator';

const CLAUDE_VERSIONS = {
  requiredVersion: CLAUDE_MIN_VERSION,
  recommendedVersion: RECOMMENDED_CLAUDE_VERSION,
};
const HOME = '/Users/me';
const UID = 501;

interface FakeFile {
  real?: string;
  uid?: number;
  mode?: number;
  dir?: boolean;
}

interface FakeOptions {
  files: Record<string, FakeFile>;
  xcode?: boolean;
  probePath?: string | null;
  versions?: Record<string, string>;
  scannedRoots?: string[];
}

function setup(o: FakeOptions) {
  const statCalls: string[] = [];
  const exec = vi.fn(
    async (
      binary: string,
      argv: readonly string[],
      opts: ExecHardenedOptions,
    ): Promise<CommandResult> => {
      expect(opts.cwd).toBe(HOME);
      if (binary === '/usr/bin/xcode-select') {
        return o.xcode
          ? {
              exitCode: 0,
              stdout: '/Library/Developer/CommandLineTools\n',
              stderr: '',
              timedOut: false,
            }
          : { exitCode: 2, stdout: '', stderr: 'error', timedOut: false };
      }
      if (binary === '/bin/zsh') {
        expect(argv[0]).toBe('-l');
        if (o.probePath === null || o.probePath === undefined) {
          return { exitCode: 1, stdout: '', stderr: '', timedOut: false };
        }
        return {
          exitCode: 0,
          stdout: `motd noise\n__CDU_PATH_START__${o.probePath}__CDU_PATH_END__`,
          stderr: '',
          timedOut: false,
        };
      }
      if (argv[0] === '--version') {
        const v = o.versions?.[binary];
        if (v === undefined) return { exitCode: 1, stdout: '', stderr: 'boom', timedOut: false };
        return { exitCode: 0, stdout: v, stderr: '', timedOut: false };
      }
      throw new Error(`unexpected exec ${binary} ${argv.join(' ')}`);
    },
  );
  const deps: ToolLocatorDeps = {
    home: HOME,
    uid: UID,
    shell: '/bin/zsh',
    tmpDirs: ['/tmp', '/private/tmp', '/private/var/folders'],
    realpath: async (p) => {
      const f = o.files[p];
      if (!f) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return f.real ?? p;
    },
    stat: async (p): Promise<FileStat> => {
      statCalls.push(p);
      const f = Object.values(o.files).find((v) => v.real === p) ?? o.files[p];
      if (!f) throw new Error('ENOENT');
      return { isFile: () => !f.dir, uid: f.uid ?? UID, mode: f.mode ?? 0o100755 };
    },
    exec,
  };
  const locator = new ToolLocator(deps, { scannedRoots: o.scannedRoots ?? [] });
  return { locator, exec, statCalls };
}

describe('ToolLocator', () => {
  it('checks candidates in order and takes the first acceptable one', async () => {
    const { locator } = setup({
      files: {
        '/usr/local/bin/git': { real: '/usr/local/Cellar/git/2.50.1/bin/git' },
        '/usr/bin/git': {},
      },
      xcode: true,
      versions: { '/usr/local/Cellar/git/2.50.1/bin/git': 'git version 2.50.1\n' },
    });
    expect(locator.candidates('git')).toEqual([
      '/opt/homebrew/bin/git',
      '/usr/local/bin/git',
      '/usr/bin/git',
      `${HOME}/.local/bin/git`,
    ]);
    expect(locator.candidates('docker')).toEqual([
      '/opt/homebrew/bin/docker',
      '/usr/local/bin/docker',
      '/usr/bin/docker',
      `${DOCKER_APP_BIN}/docker`,
      `${HOME}/.local/bin/docker`,
    ]);
    await expect(locator.locate('git')).resolves.toEqual({
      found: true,
      path: '/usr/local/Cellar/git/2.50.1/bin/git',
      version: '2.50.1',
      compatible: true,
    });
  });

  it('skips /usr/bin/git when xcode-select -p fails, and never runs the shim', async () => {
    const { locator, exec } = setup({ files: { '/usr/bin/git': { uid: 0 } }, xcode: false });
    await expect(locator.locate('git')).resolves.toEqual({
      found: false,
      path: null,
      version: null,
      compatible: false,
    });
    expect(exec.mock.calls.some(([bin]) => bin === '/usr/bin/git')).toBe(false);
    expect(exec.mock.calls.some(([bin]) => bin === '/usr/bin/xcode-select')).toBe(true);
  });

  it('uses /usr/bin/git when xcode-select -p succeeds', async () => {
    const { locator } = setup({
      files: { '/usr/bin/git': { uid: 0 } },
      xcode: true,
      versions: { '/usr/bin/git': 'git version 2.39.5 (Apple Git-154)' },
    });
    await expect(locator.locate('git')).resolves.toMatchObject({
      found: true,
      path: '/usr/bin/git',
      version: '2.39.5',
    });
  });

  it('applies the xcode-select rule to a symlink that resolves to /usr/bin/git', async () => {
    const { locator } = setup({
      files: { '/opt/homebrew/bin/git': { real: '/usr/bin/git', uid: 0 } },
      xcode: false,
    });
    await expect(locator.locate('git')).resolves.toMatchObject({ found: false });
  });

  it.each([
    ['group-writable', { mode: 0o100775 }],
    ['world-writable', { mode: 0o100757 }],
    ['owned by another user', { uid: 502 }],
    ['not executable', { mode: 0o100644 }],
    ['a directory', { dir: true }],
  ])('rejects a candidate that is %s and moves on', async (_name, bad) => {
    const { locator } = setup({
      files: {
        '/opt/homebrew/bin/docker': bad,
        [`${DOCKER_APP_BIN}/docker`]: { uid: 0 },
      },
      versions: { [`${DOCKER_APP_BIN}/docker`]: 'Docker version 28.3.2, build 578ccf6' },
    });
    await expect(locator.locate('docker')).resolves.toEqual({
      found: true,
      path: `${DOCKER_APP_BIN}/docker`,
      version: '28.3.2',
      compatible: true,
    });
  });

  it.each([
    ['node_modules', '/Users/me/proj/node_modules/.bin/claude'],
    ['tmp', '/private/tmp/evil/claude'],
    ['var/folders tmp', '/private/var/folders/xy/T/claude'],
    ['a scanned root', '/Users/me/dev/repo/bin/claude'],
  ])('rejects a candidate whose realpath is under %s', async (_name, real) => {
    const { locator } = setup({
      files: { [`${HOME}/.local/bin/claude`]: { real } },
      versions: { [real]: '2.1.400 (Claude Code)' },
      scannedRoots: ['/Users/me/dev'],
    });
    await expect(locator.locate('claude')).resolves.toMatchObject({ found: false });
  });

  it('falls back to the login-shell PATH probe, using absolute entries only', async () => {
    const { locator, exec, statCalls } = setup({
      files: {
        'relative/bin/claude': {},
        '/Users/me/.npm-global/bin/claude': { real: '/Users/me/.npm-global/lib/claude/cli' },
      },
      probePath: 'relative/bin::/Users/me/.npm-global/bin:~/bin:/usr/bin',
      versions: { '/Users/me/.npm-global/lib/claude/cli': '2.1.337 (Claude Code)' },
    });
    await expect(locator.locate('claude')).resolves.toEqual({
      found: true,
      path: '/Users/me/.npm-global/lib/claude/cli',
      version: '2.1.337',
      compatible: true,
      ...CLAUDE_VERSIONS,
    });
    const probe = exec.mock.calls.find(([bin]) => bin === '/bin/zsh');
    expect(probe?.[2].timeoutMs).toBeGreaterThan(0);
    expect(probe?.[2].cwd).toBe(HOME);
    expect(statCalls).not.toContain('relative/bin/claude');
  });

  it('reports not-found cleanly when nothing matches and the probe fails', async () => {
    const { locator } = setup({ files: {}, probePath: null });
    await expect(locator.locate('docker')).resolves.toEqual({
      found: false,
      path: null,
      version: null,
      compatible: false,
    });
  });

  it('reports an older claude as incompatible, and an unreadable version as incompatible', async () => {
    const old = setup({
      files: { [`${HOME}/.local/bin/claude`]: {} },
      versions: { [`${HOME}/.local/bin/claude`]: '2.1.310 (Claude Code)' },
    });
    await expect(old.locator.locate('claude')).resolves.toEqual({
      found: true,
      path: `${HOME}/.local/bin/claude`,
      version: '2.1.310',
      compatible: false,
      ...CLAUDE_VERSIONS,
      ...CLAUDE_VERSIONS,
    });
    const broken = setup({ files: { [`${HOME}/.local/bin/claude`]: {} } });
    await expect(broken.locator.locate('claude')).resolves.toEqual({
      found: true,
      path: `${HOME}/.local/bin/claude`,
      version: null,
      compatible: false,
      ...CLAUDE_VERSIONS,
      ...CLAUDE_VERSIONS,
    });
  });

  it('accepts the tested minimum as compatible and still reports the recommended version', async () => {
    const { locator } = setup({
      files: { [`${HOME}/.local/bin/claude`]: {} },
      versions: { [`${HOME}/.local/bin/claude`]: '2.1.311 (Claude Code)' },
    });
    await expect(locator.locate('claude')).resolves.toEqual({
      found: true,
      path: `${HOME}/.local/bin/claude`,
      version: '2.1.311',
      compatible: true,
      ...CLAUDE_VERSIONS,
    });
  });

  it('reports the required and recommended versions when claude is not found', async () => {
    const { locator } = setup({ files: {}, probePath: null });
    await expect(locator.locate('claude')).resolves.toEqual({
      found: false,
      path: null,
      version: null,
      compatible: false,
      ...CLAUDE_VERSIONS,
    });
  });

  it('picks the newer claude even when an older compatible one comes first in order', async () => {
    const { locator } = setup({
      files: {
        '/opt/homebrew/bin/claude': {},
        [`${HOME}/.local/bin/claude`]: {},
      },
      versions: {
        '/opt/homebrew/bin/claude': '2.1.337 (Claude Code)',
        [`${HOME}/.local/bin/claude`]: '2.1.400 (Claude Code)',
      },
    });
    await expect(locator.locate('claude')).resolves.toEqual({
      found: true,
      path: `${HOME}/.local/bin/claude`,
      version: '2.1.400',
      compatible: true,
      ...CLAUDE_VERSIONS,
    });
  });

  it('picks a compatible claude over an incompatible one that comes first in order', async () => {
    const { locator } = setup({
      files: {
        '/opt/homebrew/bin/claude': {},
        [`${HOME}/.local/bin/claude`]: {},
      },
      versions: {
        '/opt/homebrew/bin/claude': '2.1.300 (Claude Code)',
        [`${HOME}/.local/bin/claude`]: '2.1.340 (Claude Code)',
      },
    });
    await expect(locator.locate('claude')).resolves.toEqual({
      found: true,
      path: `${HOME}/.local/bin/claude`,
      version: '2.1.340',
      compatible: true,
      ...CLAUDE_VERSIONS,
    });
  });

  it('returns the highest claude with compatible:false when every candidate is too old', async () => {
    const { locator } = setup({
      files: {
        '/opt/homebrew/bin/claude': {},
        [`${HOME}/.local/bin/claude`]: {},
      },
      versions: {
        '/opt/homebrew/bin/claude': '2.1.300 (Claude Code)',
        [`${HOME}/.local/bin/claude`]: '2.1.310 (Claude Code)',
      },
    });
    await expect(locator.locate('claude')).resolves.toEqual({
      found: true,
      path: `${HOME}/.local/bin/claude`,
      version: '2.1.310',
      compatible: false,
      ...CLAUDE_VERSIONS,
    });
  });

  it('never chooses a newer claude that fails a trust check', async () => {
    const { locator, exec } = setup({
      files: {
        '/opt/homebrew/bin/claude': {},
        [`${HOME}/.local/bin/claude`]: { mode: 0o100757 },
      },
      versions: {
        '/opt/homebrew/bin/claude': '2.1.337 (Claude Code)',
        [`${HOME}/.local/bin/claude`]: '2.1.400 (Claude Code)',
      },
    });
    await expect(locator.locate('claude')).resolves.toEqual({
      found: true,
      path: '/opt/homebrew/bin/claude',
      version: '2.1.337',
      compatible: true,
      ...CLAUDE_VERSIONS,
    });
    expect(exec.mock.calls.some(([bin]) => bin === `${HOME}/.local/bin/claude`)).toBe(false);
  });

  it('exposes a fixed agent PATH: located tool dirs first, then the minimal system PATH', async () => {
    const { locator } = setup({
      files: {
        '/opt/homebrew/bin/git': {},
        [`${HOME}/.local/bin/claude`]: {},
      },
      versions: {
        '/opt/homebrew/bin/git': 'git version 2.50.1',
        [`${HOME}/.local/bin/claude`]: '2.1.337',
      },
      probePath: null,
    });
    expect(locator.agentPath()).toBe('/usr/bin:/bin:/usr/sbin:/sbin');
    await locator.locateAll();
    expect(locator.agentPath()).toBe(
      `/opt/homebrew/bin:${HOME}/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin`,
    );
  });

  it('runs helpers with a minimal env and never the parent env', async () => {
    const { locator, exec } = setup({
      files: { '/opt/homebrew/bin/git': {} },
      versions: { '/opt/homebrew/bin/git': 'git version 2.50.1' },
    });
    await locator.locate('git');
    for (const [, , opts] of exec.mock.calls) {
      expect(Object.keys(opts.env).sort()).toEqual(['HOME', 'LANG', 'PATH']);
    }
  });
});

describe('version helpers', () => {
  it('parses and compares versions', () => {
    expect(parseVersion('git version 2.50.1 (Apple Git-155)')).toBe('2.50.1');
    expect(parseVersion('Docker version 28.3.2, build 578ccf6')).toBe('28.3.2');
    expect(parseVersion('2.1.337 (Claude Code)')).toBe('2.1.337');
    expect(parseVersion('nonsense')).toBeNull();
    expect(compareVersions('2.1.311', CLAUDE_MIN_VERSION)).toBe(0);
    expect(compareVersions('2.10.0', '2.9.9')).toBeGreaterThan(0);
    expect(compareVersions('2.1.310', CLAUDE_MIN_VERSION)).toBeLessThan(0);
    expect(CLAUDE_MIN_VERSION).toBe('2.1.311');
    expect(RECOMMENDED_CLAUDE_VERSION).toBe('2.1.337');
  });
});
