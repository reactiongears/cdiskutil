import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { GitFixture } from '../../../../tests/fixtures/git-fixture';
import { GIT_PREFIX_FLAGS, MINIMAL_PATH } from '../command-policy';
import { execFileHardened, GIT_CONCURRENCY } from '../exec-core';
import { CommandRejectedError, runRead } from '../run-command';

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, execFile: vi.fn(actual.execFile) };
});

const execFileMock = vi.mocked(execFile);
const { execFile: realExecFile } =
  await vi.importActual<typeof import('node:child_process')>('node:child_process');

interface Call {
  file: string;
  args: string[];
  opts: Record<string, unknown>;
}
interface Outcome {
  code?: number;
  stdout?: string;
  stderr?: string;
  delayMs?: number;
}

/** Replaces execFile with a fake; returns the recorded calls. */
function fakeExec(behave: (call: Call) => Outcome = () => ({})): Call[] {
  const calls: Call[] = [];
  const fake = (
    file: string,
    args: string[],
    opts: Record<string, unknown>,
    cb: (err: Error | null, stdout: string, stderr: string) => void,
  ): unknown => {
    const call = { file, args, opts };
    calls.push(call);
    const r = behave(call);
    const done = (): void => {
      if (!r.code) cb(null, r.stdout ?? '', r.stderr ?? '');
      else cb(Object.assign(new Error('exit'), { code: r.code }), r.stdout ?? '', r.stderr ?? '');
    };
    if (r.delayMs) setTimeout(done, r.delayMs);
    else queueMicrotask(done);
    return {};
  };
  execFileMock.mockImplementation(fake as unknown as typeof execFile);
  return calls;
}

const GIT = '/usr/bin/git';
const DOCKER = '/usr/local/bin/docker';
const HARDENED_ENV = {
  GIT_OPTIONAL_LOCKS: '0',
  GIT_TERMINAL_PROMPT: '0',
  GIT_CONFIG_NOSYSTEM: '1',
  PATH: MINIMAL_PATH,
  HOME: homedir(),
  LANG: 'C',
};

beforeEach(() => {
  execFileMock.mockClear();
});

describe('runRead (spied execFile)', () => {
  it('passes the hardened env and prefix flags on every git call, with no shell option', async () => {
    const calls = fakeExec();
    const reads: string[][] = [
      ['-C', '/repo', 'worktree', 'list', '--porcelain', '-z'],
      ['-C', '/repo', 'rev-parse', '--git-common-dir'],
      ['-C', '/repo', 'log', '-n', '20'],
      ['--version'],
    ];
    for (const argv of reads) await runRead('git', argv, { binaryPath: GIT });
    expect(calls).toHaveLength(reads.length);
    calls.forEach((call, i) => {
      expect(call.file).toBe(GIT);
      expect(call.args).toEqual([...GIT_PREFIX_FLAGS, ...(reads[i] as string[])]);
      expect(call.opts.env).toEqual(HARDENED_ENV);
      expect('shell' in call.opts).toBe(false);
      expect(call.opts.cwd).toBe(homedir());
      expect(typeof call.opts.timeout).toBe('number');
      expect(typeof call.opts.maxBuffer).toBe('number');
    });
  });

  it('adds --ignore-submodules=all to status', async () => {
    const calls = fakeExec();
    await runRead('git', ['-C', '/repo', 'status', '--porcelain=v2', '-z'], { binaryPath: GIT });
    expect(calls[0]?.args).toEqual([
      ...GIT_PREFIX_FLAGS,
      '-C',
      '/repo',
      'status',
      '--ignore-submodules=all',
      '--porcelain=v2',
      '-z',
    ]);
  });

  it('accepts only the two object-directory env keys, and hardened keys win', async () => {
    const calls = fakeExec();
    await runRead('git', ['-C', '/r', 'merge-tree', '--write-tree', 'a', 'b'], {
      binaryPath: GIT,
      env: {
        GIT_OBJECT_DIRECTORY: '/tmp/objs',
        GIT_ALTERNATE_OBJECT_DIRECTORIES: '/r/.git/objects',
      },
    });
    expect(calls[0]?.opts.env).toEqual({
      ...HARDENED_ENV,
      GIT_OBJECT_DIRECTORY: '/tmp/objs',
      GIT_ALTERNATE_OBJECT_DIRECTORIES: '/r/.git/objects',
    });

    for (const env of <Array<Record<string, string>>>[
      { GIT_DIR: '/x' },
      { GIT_OPTIONAL_LOCKS: '1' },
      { PATH: '/evil' },
      { GIT_OBJECT_DIRECTORY: '/o', GIT_SSH_COMMAND: 'x' },
    ]) {
      await expect(runRead('git', ['-C', '/r', 'log'], { binaryPath: GIT, env })).rejects.toThrow(
        CommandRejectedError,
      );
    }
    expect(calls).toHaveLength(1);
  });

  it('gives docker HOME only, never DOCKER_HOST / DOCKER_CONTEXT / DOCKER_CONFIG', async () => {
    const calls = fakeExec();
    await runRead('docker', ['--context', 'desktop-linux', 'ps', '-a', '--format', 'json'], {
      binaryPath: DOCKER,
      pinnedContext: 'desktop-linux',
    });
    expect(calls[0]?.args).toEqual(['--context', 'desktop-linux', 'ps', '-a', '--format', 'json']);
    expect(calls[0]?.opts.env).toEqual({ HOME: homedir() });
    expect(calls[0]?.opts.maxBuffer).toBe(64 * 1024 * 1024);
    expect('shell' in (calls[0]?.opts ?? {})).toBe(false);
    await expect(
      runRead('docker', ['ps'], { binaryPath: DOCKER, env: { DOCKER_HOST: 'tcp://x' } }),
    ).rejects.toThrow(CommandRejectedError);
  });

  it('resolves {exitCode: 1} without throwing on a non-zero exit', async () => {
    fakeExec(() => ({ code: 1, stderr: 'not ancestor' }));
    await expect(
      runRead('git', ['-C', '/r', 'merge-base', '--is-ancestor', 'HEAD', 'origin/main'], {
        binaryPath: GIT,
      }),
    ).resolves.toEqual({ exitCode: 1, stdout: '', stderr: 'not ancestor', timedOut: false });
  });

  const rejectedGit: string[][] = [
    ['-C', '/r', 'worktree', 'remove', '--', '/r/wt'],
    ['-C', '/r', 'worktree', 'remove', '--force', '--force', '--', '/r/wt'],
    ['-C', '/r', 'worktree', 'prune'],
    ['-C', '/r', 'branch', '-d', '--', 'feat'],
    ['-C', '/r', 'branch', '-D', 'feat'],
    ['-C', '/r', 'push', 'origin', ':main'],
    ['-C', '/r', 'symbolic-ref', 'HEAD', 'refs/heads/x'],
    ['-C', '/r', 'symbolic-ref', '-d', 'HEAD'],
    ['-c', 'core.pager=sh', '-C', '/r', 'log'],
    ['-C', '/r', 'log', '--output=/tmp/x'],
    ['--exec-path=/tmp', 'log'],
    ['-C', '/r', 'log', '--pre'],
  ];
  const rejectedDocker: string[][] = [
    ['--context', 'desktop-linux', 'container', 'rm', '--', 'abcdef123456'],
    ['--context', 'desktop-linux', 'image', 'rm', '--', 'abcdef123456'],
    ['--context', 'desktop-linux', 'volume', 'rm', '--', 'data'],
    ['--context', 'desktop-linux', 'builder', 'prune', '--all', '--force'],
    ['--context', 'desktop-linux', 'image', 'prune', '--force'],
    ['system', 'prune', '-af'],
    ['-H', 'tcp://evil', 'ps'],
    ['--host', 'tcp://evil', 'ps'],
    ['--config', '/tmp/c', 'ps'],
    ['--context', 'other', 'ps'],
  ];

  it('rejects mutating, non-allowlisted and banned-flag argv before spawning', async () => {
    const calls = fakeExec();
    for (const argv of rejectedGit) {
      await expect(runRead('git', argv, { binaryPath: GIT }), argv.join(' ')).rejects.toThrow(
        CommandRejectedError,
      );
    }
    for (const argv of rejectedDocker) {
      await expect(
        runRead('docker', argv, { binaryPath: DOCKER, pinnedContext: 'desktop-linux' }),
        argv.join(' '),
      ).rejects.toThrow(CommandRejectedError);
    }
    expect(calls).toHaveLength(0);
    expect(execFileMock).not.toHaveBeenCalled();
  });

  it('rejects a relative or mismatched binary path before spawning', async () => {
    fakeExec();
    await expect(runRead('git', ['--version'], { binaryPath: 'git' })).rejects.toThrow();
    await expect(runRead('git', ['--version'], { binaryPath: '/bin/sh' })).rejects.toThrow();
    await expect(runRead('docker', ['--version'], { binaryPath: GIT })).rejects.toThrow();
    expect(execFileMock).not.toHaveBeenCalled();
  });

  it(`never has more than ${GIT_CONCURRENCY} git processes in flight`, async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const calls: Call[] = [];
    execFileMock.mockImplementation(((
      file: string,
      args: string[],
      opts: Record<string, unknown>,
      cb: (err: Error | null, stdout: string, stderr: string) => void,
    ) => {
      calls.push({ file, args, opts });
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      setTimeout(
        () => {
          inFlight -= 1;
          cb(null, 'ok', '');
        },
        1 + (calls.length % 5),
      );
      return {};
    }) as unknown as typeof execFile);

    const results = await Promise.all(
      Array.from({ length: 50 }, () =>
        runRead('git', ['-C', '/r', 'rev-parse', 'HEAD'], { binaryPath: GIT }),
      ),
    );
    expect(results).toHaveLength(50);
    expect(results.every((r) => r.exitCode === 0)).toBe(true);
    expect(calls).toHaveLength(50);
    expect(maxInFlight).toBe(GIT_CONCURRENCY);
  });

  it('does not count docker calls against the git cap', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    execFileMock.mockImplementation(((
      _file: string,
      _args: string[],
      _opts: Record<string, unknown>,
      cb: (err: Error | null, stdout: string, stderr: string) => void,
    ) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      setTimeout(() => {
        inFlight -= 1;
        cb(null, '', '');
      }, 2);
      return {};
    }) as unknown as typeof execFile);
    await Promise.all(
      Array.from({ length: 12 }, () => runRead('docker', ['ps'], { binaryPath: DOCKER })),
    );
    expect(maxInFlight).toBe(12);
  });

  it('aborting a queued git call rejects it without spawning', async () => {
    const calls = fakeExec(() => ({ delayMs: 20 }));
    const busy = Array.from({ length: GIT_CONCURRENCY }, () =>
      runRead('git', ['--version'], { binaryPath: GIT }),
    );
    const ac = new AbortController();
    const queued = runRead('git', ['--version'], { binaryPath: GIT, signal: ac.signal });
    ac.abort();
    await expect(queued).rejects.toMatchObject({ name: 'AbortError' });
    await Promise.all(busy);
    expect(calls).toHaveLength(GIT_CONCURRENCY);
  });

  it('reports a timeout as {timedOut: true, exitCode: null}', async () => {
    execFileMock.mockImplementation(((
      _f: string,
      _a: string[],
      _o: Record<string, unknown>,
      cb: (err: Error | null, stdout: string, stderr: string) => void,
    ) => {
      queueMicrotask(() =>
        cb(
          Object.assign(new Error('killed'), { killed: true, signal: 'SIGKILL', code: null }),
          '',
          '',
        ),
      );
      return {};
    }) as unknown as typeof execFile);
    await expect(runRead('git', ['--version'], { binaryPath: GIT, timeoutMs: 5 })).resolves.toEqual(
      {
        exitCode: null,
        stdout: '',
        stderr: '',
        timedOut: true,
      },
    );
  });
});

describe('execFileHardened', () => {
  it('refuses a relative binary or cwd', async () => {
    const base = { env: {}, cwd: '/', timeoutMs: 1000, maxBuffer: 1024 };
    await expect(execFileHardened('git', [], base)).rejects.toThrow();
    await expect(execFileHardened('/usr/bin/git', [], { ...base, cwd: 'rel' })).rejects.toThrow();
  });
});

describe('runRead against real git (fixture)', () => {
  let fx: GitFixture;
  let repo: string;

  beforeAll(async () => {
    fx = await GitFixture.create();
    repo = await fx.repo('primary');
    await fx.bareOrigin(repo);
    fx.addWorktree(repo, 'feature-wt', 'feature');
    await fx.commit(`${fx.root}/feature-wt`, 'feature work', { 'f.txt': 'x\n' });
  });
  afterAll(async () => {
    await fx.cleanup();
  });
  beforeEach(() => {
    execFileMock.mockImplementation(realExecFile);
  });

  it('resolves exit 1 for merge-base --is-ancestor of an unmerged branch', async () => {
    const r = await runRead(
      'git',
      ['-C', `${fx.root}/feature-wt`, 'merge-base', '--is-ancestor', 'HEAD', 'origin/main'],
      { binaryPath: fx.gitPath },
    );
    expect(r).toMatchObject({ exitCode: 1, timedOut: false });
  });

  it('lists worktrees with the hardened prefix', async () => {
    const r = await runRead('git', ['-C', repo, 'worktree', 'list', '--porcelain', '-z'], {
      binaryPath: fx.gitPath,
    });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain(`worktree ${fx.root}/feature-wt`);
    expect(r.stdout).toContain('branch refs/heads/feature');
  });

  it('reads status with submodules ignored', async () => {
    const r = await runRead('git', ['-C', repo, 'status', '--porcelain=v2', '-z'], {
      binaryPath: fx.gitPath,
    });
    expect(r).toMatchObject({ exitCode: 0, stdout: '' });
  });
});
