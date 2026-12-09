import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GIT_PREFIX_FLAGS, MINIMAL_PATH } from '@node/exec/command-policy';
import { GIT_CONCURRENCY } from '@node/exec/exec-core';
import { runRead } from '@node/exec/run-command';
import {
  assertPermit,
  createExecutionPermit,
  PermitError,
  registerGrant,
  revokePermit,
  type ExecutionPermit,
} from '../execution-permit';
import { isSafeBranchName, matchMutatingArgv, runMutating } from '../run-mutating';

vi.mock('node:child_process', () => ({ execFile: vi.fn() }));

const execFileMock = vi.mocked(execFile);

interface Call {
  file: string;
  args: string[];
  opts: Record<string, unknown>;
}

function fakeExec(delayMs = 0): Call[] {
  const calls: Call[] = [];
  execFileMock.mockImplementation(((
    file: string,
    args: string[],
    opts: Record<string, unknown>,
    cb: (err: Error | null, stdout: string, stderr: string) => void,
  ) => {
    calls.push({ file, args, opts });
    setTimeout(() => cb(null, '', ''), delayMs);
    return {};
  }) as unknown as typeof execFile);
  return calls;
}

const GIT = '/opt/homebrew/bin/git';
const DOCKER = '/usr/local/bin/docker';
const CTX = 'desktop-linux';
const ID = 'abcdef0123456789';

let runCounter = 0;
function freshPermit(): ExecutionPermit {
  const grant = { planId: `plan-${++runCounter}` };
  registerGrant(grant);
  return createExecutionPermit(grant, `run-${runCounter}`);
}

const GIT_SHAPES: string[][] = [
  ['git', '-C', '/repo', 'worktree', 'remove', '--', '/repo-wt/feat'],
  ['git', '-C', '/repo', 'worktree', 'remove', '--force', '--', '/repo-wt/feat'],
  ['git', '-C', '/repo', 'worktree', 'remove', '--force', '--force', '--', '/repo-wt/feat'],
  ['git', '-C', '/repo', 'branch', '-d', '--', 'feature/x-1'],
  ['git', '-C', '/repo', 'worktree', 'prune'],
];
const DOCKER_SHAPES: string[][] = [
  ['docker', '--context', CTX, 'container', 'rm', '--', ID],
  ['docker', '--context', CTX, 'image', 'rm', '--', ID],
  ['docker', '--context', CTX, 'volume', 'rm', '--', 'my_data.v1'],
  ['docker', '--context', CTX, 'builder', 'prune', '--all', '--force'],
  ['docker', '--context', CTX, 'image', 'prune', '--force'],
];

beforeEach(() => {
  execFileMock.mockReset();
});

describe('execution permits', () => {
  it('needs a registered grant, and gives one permit per grant', () => {
    const grant = {};
    expect(() => createExecutionPermit(grant, 'r')).toThrow(PermitError);
    registerGrant(grant);
    const permit = createExecutionPermit(grant, 'r');
    expect(() => assertPermit(permit)).not.toThrow();
    expect(() => createExecutionPermit(grant, 'r2')).toThrow(PermitError);
    expect(() => registerGrant(grant)).toThrow(PermitError);
  });

  it('is frozen and identity-based; look-alikes and revoked permits fail', () => {
    const permit = freshPermit();
    expect(Object.isFrozen(permit)).toBe(true);
    expect(() => assertPermit({ ...permit })).toThrow(PermitError);
    expect(() => assertPermit(structuredClone(permit))).toThrow(PermitError);
    expect(() => assertPermit({ runId: permit.runId })).toThrow(PermitError);
    expect(() => assertPermit(null)).toThrow(PermitError);
    expect(() => assertPermit(undefined)).toThrow(PermitError);
    revokePermit(permit);
    expect(() => assertPermit(permit)).toThrow(PermitError);
    revokePermit(permit);
  });
});

describe('runMutating permit gate', () => {
  const argv = GIT_SHAPES[0] as string[];

  it('throws before execFile with no permit, a look-alike or a revoked permit', async () => {
    fakeExec();
    const revoked = freshPermit();
    revokePermit(revoked);
    const lookAlikes: unknown[] = [
      undefined,
      null,
      {},
      { runId: 'run-1' },
      Object.freeze({ runId: 'run-1' }),
      revoked,
      { ...freshPermit() },
    ];
    for (const permit of lookAlikes) {
      await expect(
        runMutating(permit as ExecutionPermit, argv, { binaryPath: GIT }),
      ).rejects.toThrow(PermitError);
    }
    expect(execFileMock).not.toHaveBeenCalled();
  });

  it('does not spawn when the permit is revoked while waiting for a git slot', async () => {
    const calls = fakeExec(20);
    const busy = Array.from({ length: GIT_CONCURRENCY }, () =>
      runRead('git', ['--version'], { binaryPath: GIT }),
    );
    const permit = freshPermit();
    const pending = runMutating(permit, argv, { binaryPath: GIT });
    revokePermit(permit);
    await expect(pending).rejects.toThrow(PermitError);
    await Promise.all(busy);
    expect(calls.every((c) => !c.args.includes('remove'))).toBe(true);
  });
});

describe('runMutating shapes', () => {
  it('runs each spec 5.2 git shape with the hardened env and prefix flags', async () => {
    const calls = fakeExec();
    for (const argv of GIT_SHAPES) {
      await runMutating(freshPermit(), argv, { binaryPath: GIT });
    }
    expect(calls).toHaveLength(GIT_SHAPES.length);
    calls.forEach((call, i) => {
      expect(call.file).toBe(GIT);
      expect(call.args).toEqual([...GIT_PREFIX_FLAGS, ...(GIT_SHAPES[i] as string[]).slice(1)]);
      expect(call.opts.env).toEqual({
        GIT_OPTIONAL_LOCKS: '0',
        GIT_TERMINAL_PROMPT: '0',
        GIT_CONFIG_NOSYSTEM: '1',
        PATH: MINIMAL_PATH,
        HOME: homedir(),
        LANG: 'C',
      });
      expect('shell' in call.opts).toBe(false);
    });
  });

  it('runs each spec 5.2 docker shape with HOME-only env', async () => {
    const calls = fakeExec();
    for (const argv of DOCKER_SHAPES) {
      await runMutating(freshPermit(), argv, { binaryPath: DOCKER, pinnedContext: CTX });
    }
    expect(calls.map((c) => c.args)).toEqual(DOCKER_SHAPES.map((a) => a.slice(1)));
    for (const call of calls) {
      expect(call.file).toBe(DOCKER);
      expect(call.opts.env).toEqual({ HOME: homedir() });
    }
  });

  it('classifies shapes', () => {
    expect(GIT_SHAPES.map((a) => matchMutatingArgv(a))).toEqual([
      'git-worktree-remove',
      'git-worktree-remove',
      'git-worktree-remove',
      'git-branch-delete',
      'git-worktree-prune',
    ]);
    expect(DOCKER_SHAPES.map((a) => matchMutatingArgv(a, CTX))).toEqual([
      'docker-container-rm',
      'docker-image-rm',
      'docker-volume-rm',
      'docker-builder-prune',
      'docker-image-prune',
    ]);
  });

  const rejected: Array<[string, string[]]> = [
    // git
    ['branch -D', ['git', '-C', '/r', 'branch', '-D', '--', 'feat']],
    ['branch -d -f', ['git', '-C', '/r', 'branch', '-d', '-f', '--', 'feat']],
    ['branch --delete --force', ['git', '-C', '/r', 'branch', '--delete', '--force', '--', 'f']],
    ['branch without --', ['git', '-C', '/r', 'branch', '-d', 'feat']],
    ['branch name like a flag', ['git', '-C', '/r', 'branch', '-d', '--', '-D']],
    ['branch name with ..', ['git', '-C', '/r', 'branch', '-d', '--', 'a..b']],
    ['two branches', ['git', '-C', '/r', 'branch', '-d', '--', 'a', 'b']],
    ['worktree remove without --', ['git', '-C', '/r', 'worktree', 'remove', '/r/wt']],
    ['worktree remove -f', ['git', '-C', '/r', 'worktree', 'remove', '-f', '--', '/r/wt']],
    [
      'worktree remove triple force',
      ['git', '-C', '/r', 'worktree', 'remove', '--force', '--force', '--force', '--', '/r/wt'],
    ],
    ['worktree remove relative path', ['git', '-C', '/r', 'worktree', 'remove', '--', 'wt']],
    ['worktree remove /', ['git', '-C', '/r', 'worktree', 'remove', '--', '/']],
    ['worktree remove ..', ['git', '-C', '/r', 'worktree', 'remove', '--', '/r/../home']],
    ['worktree remove two paths', ['git', '-C', '/r', 'worktree', 'remove', '--', '/a', '/b']],
    ['worktree prune -v extra', ['git', '-C', '/r', 'worktree', 'prune', '--expire', 'now']],
    ['no -C', ['git', 'worktree', 'prune']],
    ['relative -C', ['git', '-C', 'r', 'worktree', 'prune']],
    ['-c injection', ['git', '-c', 'core.hooksPath=/x', '-C', '/r', 'worktree', 'prune']],
    ['clean', ['git', '-C', '/r', 'clean', '-fdx']],
    ['reset', ['git', '-C', '/r', 'reset', '--hard']],
    // docker
    ['container rm -f', ['docker', '--context', CTX, 'container', 'rm', '-f', '--', ID]],
    ['container rm --force', ['docker', '--context', CTX, 'container', 'rm', '--force', '--', ID]],
    ['image rm -f', ['docker', '--context', CTX, 'image', 'rm', '-f', ID]],
    ['volume rm -f', ['docker', '--context', CTX, 'volume', 'rm', '-f', '--', 'data']],
    ['rm without --', ['docker', '--context', CTX, 'container', 'rm', ID]],
    ['short id', ['docker', '--context', CTX, 'image', 'rm', '--', 'abc123']],
    ['uppercase id', ['docker', '--context', CTX, 'image', 'rm', '--', 'ABCDEF0123456789']],
    ['sha256: prefix', ['docker', '--context', CTX, 'image', 'rm', '--', `sha256:${ID}`]],
    ['name instead of id', ['docker', '--context', CTX, 'container', 'rm', '--', 'my-db']],
    ['two ids', ['docker', '--context', CTX, 'image', 'rm', '--', ID, ID]],
    ['dash volume', ['docker', '--context', CTX, 'volume', 'rm', '--', '-rf']],
    ['volume with /', ['docker', '--context', CTX, 'volume', 'rm', '--', 'a/b']],
    ['builder prune without --all', ['docker', '--context', CTX, 'builder', 'prune', '--force']],
    ['builder prune -af', ['docker', '--context', CTX, 'builder', 'prune', '-af']],
    ['image prune -a', ['docker', '--context', CTX, 'image', 'prune', '--all', '--force']],
    ['image prune -f', ['docker', '--context', CTX, 'image', 'prune', '-f']],
    ['system prune', ['docker', '--context', CTX, 'system', 'prune', '--force']],
    ['volume prune', ['docker', '--context', CTX, 'volume', 'prune', '--force']],
    ['rmi', ['docker', '--context', CTX, 'rmi', ID]],
    ['no --context', ['docker', 'container', 'rm', '--', ID]],
    ['other context', ['docker', '--context', 'other', 'container', 'rm', '--', ID]],
    ['-H', ['docker', '-H', 'tcp://x', 'container', 'rm', '--', ID]],
    // neither
    ['sh', ['sh', '-c', 'rm -rf /']],
    ['rm', ['rm', '-rf', '/']],
    ['empty', []],
  ];

  it.each(rejected)('rejects %s before execFile', async (_name, argv) => {
    fakeExec();
    await expect(
      runMutating(freshPermit(), argv, {
        binaryPath: argv[0] === 'docker' ? DOCKER : GIT,
        pinnedContext: CTX,
      }),
    ).rejects.toThrow();
    expect(execFileMock).not.toHaveBeenCalled();
  });

  it('rejects a docker shape when no context is pinned', async () => {
    fakeExec();
    await expect(
      runMutating(freshPermit(), DOCKER_SHAPES[0] as string[], { binaryPath: DOCKER }),
    ).rejects.toThrow();
    expect(execFileMock).not.toHaveBeenCalled();
  });

  it('rejects a binary that is relative or not the named tool', async () => {
    fakeExec();
    const argv = GIT_SHAPES[4] as string[];
    for (const binaryPath of ['git', '/bin/sh', '/usr/local/bin/docker']) {
      await expect(runMutating(freshPermit(), argv, { binaryPath })).rejects.toThrow();
    }
    expect(execFileMock).not.toHaveBeenCalled();
  });
});

describe('isSafeBranchName', () => {
  it('accepts ordinary branch names and refuses flag-like or malformed ones', () => {
    for (const ok of ['main', 'feature/x-1', 'claude/fix_bug.2', 'release-1.2']) {
      expect(isSafeBranchName(ok), ok).toBe(true);
    }
    for (const bad of [
      '',
      '-D',
      '--force',
      'a..b',
      'a b',
      'a~1',
      'a^',
      'a:b',
      'a/',
      'a.lock',
      '.a',
      'a//b',
      '@',
      'HEAD',
      'a@{1}',
    ]) {
      expect(isSafeBranchName(bad), bad).toBe(false);
    }
  });
});
