import { describe, expect, it } from 'vitest';
import {
  buildDockerEnv,
  buildDockerReadArgv,
  buildGitEnv,
  buildGitReadArgv,
  CommandRejectedError,
  GIT_PREFIX_FLAGS,
  isCleanAbsolutePath,
  MINIMAL_PATH,
} from '../command-policy';

const HARDENED = {
  GIT_OPTIONAL_LOCKS: '0',
  GIT_TERMINAL_PROMPT: '0',
  GIT_CONFIG_NOSYSTEM: '1',
  PATH: MINIMAL_PATH,
  HOME: '/Users/me',
  LANG: 'C',
};

describe('buildGitEnv', () => {
  it('is built from nothing: exactly the hardened keys', () => {
    expect(buildGitEnv('/Users/me')).toEqual(HARDENED);
  });

  it('accepts GIT_OBJECT_DIRECTORY and GIT_ALTERNATE_OBJECT_DIRECTORIES only', () => {
    expect(
      buildGitEnv('/Users/me', {
        GIT_OBJECT_DIRECTORY: '/tmp/objs',
        GIT_ALTERNATE_OBJECT_DIRECTORIES: '/repo/.git/objects:/other/objects',
      }),
    ).toEqual({
      ...HARDENED,
      GIT_OBJECT_DIRECTORY: '/tmp/objs',
      GIT_ALTERNATE_OBJECT_DIRECTORIES: '/repo/.git/objects:/other/objects',
    });
    for (const key of [
      'GIT_DIR',
      'GIT_WORK_TREE',
      'GIT_CONFIG_GLOBAL',
      'GIT_SSH_COMMAND',
      'PATH',
      'HOME',
      'GIT_OPTIONAL_LOCKS',
    ]) {
      expect(() => buildGitEnv('/Users/me', { [key]: '/x' }), key).toThrow(CommandRejectedError);
    }
  });

  it('rejects relative or NUL-bearing object directories', () => {
    expect(() => buildGitEnv('/h', { GIT_OBJECT_DIRECTORY: 'objs' })).toThrow(CommandRejectedError);
    expect(() => buildGitEnv('/h', { GIT_ALTERNATE_OBJECT_DIRECTORIES: '/a:rel' })).toThrow();
    expect(() => buildGitEnv('/h', { GIT_OBJECT_DIRECTORY: '/a\0b' })).toThrow();
  });

  it('hardened keys always win over per-call env', () => {
    // Even if a caller sneaks a hardened key past the allowlist via the prototype chain,
    // the spread order keeps the hardened values.
    const extra = Object.create({ GIT_OPTIONAL_LOCKS: '1' }) as Record<string, string>;
    extra.GIT_OBJECT_DIRECTORY = '/tmp/o';
    const env = buildGitEnv('/Users/me', extra);
    expect(env.GIT_OPTIONAL_LOCKS).toBe('0');
    expect(env.GIT_OBJECT_DIRECTORY).toBe('/tmp/o');
  });
});

describe('buildDockerEnv', () => {
  it('is HOME only', () => {
    expect(buildDockerEnv('/Users/me')).toEqual({ HOME: '/Users/me' });
  });
});

describe('buildGitReadArgv', () => {
  it('prefixes every allowed read with the hardening flags', () => {
    const reads: string[][] = [
      ['--version'],
      ['-C', '/repo', 'rev-parse', '--path-format=absolute', '--git-common-dir'],
      ['-C', '/repo', 'rev-parse', '--git-path', 'rebase-merge'],
      ['-C', '/repo', 'worktree', 'list', '--porcelain', '-z'],
      ['-C', '/repo', 'rev-list', '--count', 'HEAD', '--not', '--remotes'],
      ['-C', '/repo', 'merge-base', '--is-ancestor', 'HEAD', 'origin/main'],
      ['-C', '/repo', 'merge-tree', '--write-tree', 'origin/main', 'HEAD'],
      ['-C', '/repo', 'for-each-ref', '--format=%(refname)', 'refs/heads'],
      ['-C', '/repo', 'symbolic-ref', '--short', '-q', 'refs/remotes/origin/HEAD'],
      ['-C', '/repo', 'log', '-n', '20', '--pretty=format:%H'],
      ['-C', '/repo', 'ls-files', '--others', '--exclude-standard', '-z'],
    ];
    for (const argv of reads) {
      expect(buildGitReadArgv(argv), argv.join(' ')).toEqual([...GIT_PREFIX_FLAGS, ...argv]);
    }
    expect(GIT_PREFIX_FLAGS).toEqual([
      '--no-pager',
      '-c',
      'core.fsmonitor=false',
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'core.pager=cat',
      '-c',
      'gpg.program=false',
    ]);
  });

  it('always adds --ignore-submodules=all to status', () => {
    expect(buildGitReadArgv(['-C', '/repo', 'status', '--porcelain=v2', '-z'])).toEqual([
      ...GIT_PREFIX_FLAGS,
      '-C',
      '/repo',
      'status',
      '--ignore-submodules=all',
      '--porcelain=v2',
      '-z',
    ]);
    expect(() => buildGitReadArgv(['status', '--ignore-submodules=none'])).toThrow(
      CommandRejectedError,
    );
  });

  const rejected: Array<[string, string[]]> = [
    ['worktree remove', ['-C', '/r', 'worktree', 'remove', '--', '/r/wt']],
    ['worktree remove --force', ['-C', '/r', 'worktree', 'remove', '--force', '--', '/r/wt']],
    ['worktree prune', ['-C', '/r', 'worktree', 'prune']],
    ['worktree add', ['-C', '/r', 'worktree', 'add', '/r/x']],
    ['branch -d', ['-C', '/r', 'branch', '-d', '--', 'feat']],
    ['branch -D', ['-C', '/r', 'branch', '-D', 'feat']],
    ['fetch', ['-C', '/r', 'fetch']],
    ['gc', ['-C', '/r', 'gc']],
    ['clean', ['-C', '/r', 'clean', '-fdx']],
    ['reset', ['-C', '/r', 'reset', '--hard']],
    ['update-ref', ['-C', '/r', 'update-ref', '-d', 'refs/heads/x']],
    ['config', ['-C', '/r', 'config', 'core.hooksPath', '/x']],
    ['symbolic-ref write', ['-C', '/r', 'symbolic-ref', 'HEAD', 'refs/heads/evil']],
    ['symbolic-ref -d', ['-C', '/r', 'symbolic-ref', '-d', 'HEAD']],
    ['symbolic-ref --delete', ['-C', '/r', 'symbolic-ref', '--delete', 'HEAD']],
    ['symbolic-ref -m', ['-C', '/r', 'symbolic-ref', '-m', 'msg', 'HEAD', 'refs/heads/x']],
    ['-c global', ['-c', 'core.pager=evil', 'log']],
    ['-c after subcommand', ['-C', '/r', 'log', '-c']],
    ['--output', ['-C', '/r', 'log', '--output=/tmp/x']],
    ['--output abbreviation', ['-C', '/r', 'log', '--out=/tmp/x']],
    ['--output-directory', ['-C', '/r', 'log', '--output-directory', '/tmp']],
    ['--exec-path', ['--exec-path=/tmp', 'log']],
    ['--exec-path after subcommand', ['-C', '/r', 'rev-parse', '--exec-path']],
    ['--pre', ['-C', '/r', 'log', '--pre']],
    ['--config-env', ['--config-env=core.pager=X', 'log']],
    ['--ext-diff', ['-C', '/r', 'log', '-p', '--ext-diff']],
    ['--git-dir global', ['--git-dir=/x', 'log']],
    ['relative -C', ['-C', 'repo', 'log']],
    ['-C with ..', ['-C', '/r/../x', 'log']],
    ['NUL', ['-C', '/r', 'log', 'a\0b']],
    ['empty', []],
    ['no subcommand', ['-C', '/r']],
  ];
  it.each(rejected)('rejects %s', (_name, argv) => {
    expect(() => buildGitReadArgv(argv)).toThrow(CommandRejectedError);
  });

  it('keeps --pretty usable while --pre is banned', () => {
    expect(() => buildGitReadArgv(['-C', '/r', 'log', '--pretty=oneline'])).not.toThrow();
  });
});

describe('buildDockerReadArgv', () => {
  const allowed: string[][] = [
    ['--version'],
    ['version', '--format', 'json'],
    ['info', '--format', 'json'],
    ['context', 'inspect'],
    ['system', 'df', '-v', '--format', 'json'],
    ['ps', '-a', '--format', 'json'],
    ['volume', 'ls', '--format', 'json'],
    ['image', 'ls', '--format', 'json'],
    ['inspect', 'abcdef123456'],
    ['--context', 'desktop-linux', 'ps', '-a'],
    ['--context=desktop-linux', 'image', 'ls'],
  ];
  it.each(allowed.map((a) => [a.join(' '), a] as const))('allows %s', (_n, argv) => {
    expect(buildDockerReadArgv(argv, 'desktop-linux')).toEqual(argv);
  });

  const rejected: Array<[string, string[]]> = [
    ['container rm', ['container', 'rm', '--', 'abcdef123456']],
    ['image rm', ['image', 'rm', '--', 'abcdef123456']],
    ['rmi', ['rmi', 'abcdef123456']],
    ['volume rm', ['volume', 'rm', '--', 'data']],
    ['builder prune', ['builder', 'prune', '--all', '--force']],
    ['image prune', ['image', 'prune', '--force']],
    ['system prune', ['system', 'prune', '-af']],
    ['run', ['run', 'alpine']],
    ['exec', ['exec', 'x', 'sh']],
    ['context use', ['context', 'use', 'other']],
    ['-H', ['-H', 'tcp://evil:2375', 'ps']],
    ['-H joined', ['-Htcp://evil:2375', 'ps']],
    ['--host', ['--host', 'tcp://evil:2375', 'ps']],
    ['--host=', ['--host=unix:///x.sock', 'ps']],
    ['--config', ['--config', '/tmp/cfg', 'ps']],
    ['--config=', ['ps', '--config=/tmp/cfg']],
    ['-c context shorthand', ['-c', 'other', 'ps']],
    ['--context other', ['--context', 'other', 'ps']],
    ['--context=other', ['--context=other', 'ps']],
    ['--context missing value', ['ps', '--context']],
    ['other global flag', ['--log-level', 'debug', 'ps']],
  ];
  it.each(rejected)('rejects %s', (_name, argv) => {
    expect(() => buildDockerReadArgv(argv, 'desktop-linux')).toThrow(CommandRejectedError);
  });

  it('rejects any --context when no context is pinned', () => {
    expect(() => buildDockerReadArgv(['--context', 'default', 'ps'])).toThrow(CommandRejectedError);
    expect(buildDockerReadArgv(['ps'])).toEqual(['ps']);
  });
});

describe('isCleanAbsolutePath', () => {
  it('accepts only normalized absolute paths', () => {
    expect(isCleanAbsolutePath('/a/b')).toBe(true);
    expect(isCleanAbsolutePath('/')).toBe(true);
    for (const p of ['a/b', '/a/../b', '/a//b', '/a/b/', '/a/./b', '', '/a\0']) {
      expect(isCleanAbsolutePath(p), p).toBe(false);
    }
  });
});
