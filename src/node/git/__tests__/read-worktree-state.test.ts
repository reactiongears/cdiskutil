import { existsSync } from 'node:fs';
import { lstat, mkdir, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GitFixture } from '../../../../tests/fixtures/git-fixture';
import {
  buildUndetectableDefault,
  buildWorktreeStates,
  type WorktreeStatesFixture,
} from '../../../../tests/fixtures/worktree-states';
import type { WorktreeFlags } from '@shared/contracts';
import { runRead, type CommandResult } from '../../exec/run-command';
import {
  isVolumeMounted,
  parseGitVersion,
  readRepoWorktrees,
  supportsSquashCheck,
  toFreshStatus,
  worktreeFingerprint,
  type ReadWorktreeContext,
  type RepoWorktreeState,
  type RunReadFn,
  type WorktreeGitState,
} from '../read-worktree-state';

const LONG = 60_000;

let F: WorktreeStatesFixture;
let base: ReadWorktreeContext;

beforeAll(async () => {
  F = await buildWorktreeStates();
  base = { gitPath: F.fx.gitPath, staleDays: 14 };
}, LONG);

afterAll(async () => {
  await F?.cleanup();
});

interface Call {
  argv: string[];
  env: Record<string, string> | undefined;
}
type Intercept = (argv: readonly string[]) => CommandResult | 'throw' | undefined;

function spy(intercept?: Intercept): { fn: RunReadFn; calls: Call[] } {
  const calls: Call[] = [];
  const fn: RunReadFn = async (tool, argv, opts) => {
    calls.push({ argv: [...argv], env: opts.env });
    const r = intercept?.(argv);
    if (r === 'throw') throw new Error('injected spawn failure');
    if (r !== undefined) return r;
    return runRead(tool, argv, opts);
  };
  return { fn, calls };
}

const sub = (argv: readonly string[]): string | undefined => (argv[0] === '-C' ? argv[2] : argv[0]);

function byPath(state: RepoWorktreeState, p: string): WorktreeGitState {
  const found = state.worktrees.find((w) => w.path === p);
  if (!found) throw new Error(`no worktree ${p}`);
  return found;
}

describe('readRepoWorktrees: real-git states', () => {
  let state: RepoWorktreeState;
  beforeAll(async () => {
    state = await readRepoWorktrees(F.repo, base);
  }, LONG);

  it('reads repo-level facts', () => {
    expect(state.defaultBranch).toBe('main');
    expect(state.squashCheck).toBe(true);
    expect(state.commonDir).toBe(path.join(F.repo, '.git'));
    // primary + 13 linked
    expect(state.worktrees).toHaveLength(14);
  });

  it('primary', () => {
    const p = byPath(state, F.repo);
    expect(p.flags).toMatchObject({ primary: true, dirty: false, missing: false });
    expect(p.branch).toBe('main');
    expect(state.worktrees.filter((w) => w.flags.primary)).toHaveLength(1);
  });

  it('merged (true merge)', () => {
    const w = byPath(state, F.wt.merged);
    expect(w.flags).toEqual({
      primary: false,
      merged: true,
      dirty: false,
      unpushed: 0,
      detached: false,
      locked: false,
      prunable: false,
      missing: false,
      stale: false,
    });
    expect(w.readFailed).toBe(false);
    expect(w.dirtyFileCount).toBe(0);
    expect(w.operationInProgress).toBeNull();
  });

  it('squash-merged', () => {
    const w = byPath(state, F.wt.squashMerged);
    expect(w.flags).toMatchObject({ merged: true, dirty: false, unpushed: 0 });
  });

  it('dirty', () => {
    const w = byPath(state, F.wt.dirty);
    expect(w.flags).toMatchObject({ dirty: true, merged: true, unpushed: 0 });
    expect(w.dirtyFileCount).toBe(2);
    expect(w.readFailed).toBe(false);
  });

  it('unpushed with no upstream', () => {
    const w = byPath(state, F.wt.unpushed);
    expect(w.flags).toMatchObject({ unpushed: 1, merged: false, dirty: false });
    expect(w.ahead).toBeNull();
    expect(w.behind).toBeNull();
  });

  it('detached', () => {
    const w = byPath(state, F.wt.detached);
    expect(w.flags).toMatchObject({ detached: true, merged: true });
    expect(w.branch).toBeNull();
  });

  it('locked with a multi-line reason', () => {
    const w = byPath(state, F.wt.locked);
    expect(w.flags.locked).toBe(true);
    expect(w.lockReason).toBe(F.lockReason);
  });

  it('prunable (fails closed, volume mounted)', () => {
    const w = byPath(state, F.wt.prunable);
    expect(w.flags).toMatchObject({
      prunable: true,
      missing: true,
      dirty: true,
      merged: false,
      unpushed: 'unknown',
    });
    expect(w.prunableReason).toMatch(/non-existent/);
    expect(w.volumeMounted).toBe(true);
  });

  it('merge in progress in a linked worktree (path with a space)', () => {
    const w = byPath(state, F.wt.merging);
    expect(w.operationInProgress).toBe('merge');
    expect(w.flags.dirty).toBe(true);
    expect(w.flags.merged).toBe(false);
  });

  it('rebase in progress in a linked worktree', () => {
    const w = byPath(state, F.wt.rebasing);
    expect(w.operationInProgress).toBe('rebase');
    expect(w.flags.dirty).toBe(true);
  });

  it('operationInProgress is per worktree', () => {
    expect(byPath(state, F.repo).operationInProgress).toBeNull();
    expect(byPath(state, F.wt.dirty).operationInProgress).toBeNull();
  });

  it('ahead / behind from upstream:track', () => {
    expect(byPath(state, F.wt.aheadOnly)).toMatchObject({ ahead: 1, behind: 0 });
    expect(byPath(state, F.wt.behindOnly)).toMatchObject({ ahead: 0, behind: 1 });
    expect(byPath(state, F.wt.aheadBehind)).toMatchObject({ ahead: 2, behind: 1 });
    expect(byPath(state, F.wt.goneUpstream)).toMatchObject({ ahead: null, behind: null });
    expect(byPath(state, F.wt.merged)).toMatchObject({ ahead: null, behind: null });
    expect(byPath(state, F.repo)).toMatchObject({ ahead: 0, behind: 0 });
  });

  it('lastTouched comes from the HEAD commit or the index', () => {
    for (const w of state.worktrees) {
      if (w.flags.missing) continue;
      expect(['head_commit', 'index_mtime']).toContain(w.lastTouchedSource);
      expect(w.lastTouched).toBeGreaterThan(Date.now() - 3_600_000);
    }
  });

  it('builds a FreshStatus', () => {
    const fresh = toFreshStatus(byPath(state, F.wt.merging));
    expect(fresh).toMatchObject({
      kind: 'worktree',
      operationInProgress: true,
      volumeMounted: true,
    });
  });
});

describe('readRepoWorktrees: no remote', () => {
  it(
    'unpushed is unknown and nothing is merged',
    async () => {
      const s = await readRepoWorktrees(F.lonelyRepo, base);
      expect(s.defaultBranch).toBeNull();
      expect(s.squashCheck).toBe(false);
      for (const w of s.worktrees) {
        expect(w.flags.unpushed).toBe('unknown');
        expect(w.flags.merged).toBe(false);
      }
      expect(byPath(s, F.lonelyWt).flags.primary).toBe(false);
    },
    LONG,
  );
});

describe('stale', () => {
  it(
    'uses staleDays and never marks merged worktrees stale',
    async () => {
      const s = await readRepoWorktrees(F.repo, { ...base, now: Date.now() + 30 * 86_400_000 });
      expect(byPath(s, F.wt.unpushed).flags.stale).toBe(true);
      expect(byPath(s, F.wt.merged).flags.stale).toBe(false);
      const s2 = await readRepoWorktrees(F.repo, {
        ...base,
        staleDays: 60,
        now: Date.now() + 30 * 86_400_000,
      });
      expect(byPath(s2, F.wt.unpushed).flags.stale).toBe(false);
    },
    LONG,
  );
});

describe('squash path guards', () => {
  it(
    'an undetectable default branch never sets merged',
    async () => {
      const fx = await GitFixture.create('cdu-wts-trunk-');
      try {
        const { repo, squashMerged } = await buildUndetectableDefault(fx);
        const { fn, calls } = spy();
        const s = await readRepoWorktrees(repo, { ...base, gitPath: fx.gitPath, runRead: fn });
        expect(s.defaultBranch).toBeNull();
        expect(s.squashCheck).toBe(false);
        expect(byPath(s, squashMerged).flags.merged).toBe(false);
        expect(
          calls.some((c) => sub(c.argv) === 'merge-tree' || sub(c.argv) === 'merge-base'),
        ).toBe(false);
      } finally {
        await fx.cleanup();
      }
    },
    LONG,
  );

  it(
    'git older than 2.38 skips the squash check',
    async () => {
      const { fn, calls } = spy();
      const s = await readRepoWorktrees(F.repo, {
        ...base,
        gitVersion: 'git version 2.37.9',
        runRead: fn,
      });
      expect(s.squashCheck).toBe(false);
      expect(byPath(s, F.wt.squashMerged).flags.merged).toBe(false);
      expect(byPath(s, F.wt.merged).flags.merged).toBe(true);
      expect(calls.some((c) => sub(c.argv) === 'merge-tree')).toBe(false);
    },
    LONG,
  );

  it(
    'an unreadable git version skips the squash check',
    async () => {
      const s = await readRepoWorktrees(F.repo, { ...base, gitVersion: null });
      expect(s.squashCheck).toBe(false);
      expect(byPath(s, F.wt.squashMerged).flags.merged).toBe(false);
    },
    LONG,
  );

  it(
    'a conflicting merge-tree (exit 1) is not merged and not a read failure',
    async () => {
      const { fn } = spy((argv) =>
        sub(argv) === 'merge-tree'
          ? { exitCode: 1, stdout: `${'f'.repeat(40)}\n`, stderr: '', timedOut: false }
          : undefined,
      );
      const s = await readRepoWorktrees(F.repo, {
        ...base,
        squashStrategy: 'write-tree',
        runRead: fn,
      });
      const w = byPath(s, F.wt.squashMerged);
      expect(w.flags.merged).toBe(false);
      expect(w.readFailed).toBe(false);
      expect(w.flags.dirty).toBe(false);
    },
    LONG,
  );

  it(
    'write-tree: a squash-merged worktree is merged',
    async () => {
      const s = await readRepoWorktrees(F.repo, { ...base, squashStrategy: 'write-tree' });
      expect(s.squashCheck).toBe(true);
      expect(byPath(s, F.wt.squashMerged).flags).toMatchObject({ merged: true, dirty: false });
      expect(byPath(s, F.wt.unpushed).flags.merged).toBe(false);
      expect(byPath(s, F.wt.merging).flags.merged).toBe(false);
    },
    LONG,
  );

  it(
    'trivial-merge: any output means not merged; a non-zero exit fails closed',
    async () => {
      const printed = spy((argv) =>
        sub(argv) === 'merge-tree'
          ? { exitCode: 0, stdout: 'added in remote\n', stderr: '', timedOut: false }
          : undefined,
      );
      const s1 = await readRepoWorktrees(F.repo, { ...base, runRead: printed.fn });
      expect(byPath(s1, F.wt.squashMerged).flags).toMatchObject({ merged: false, dirty: false });
      expect(printed.calls.some((c) => c.argv.includes('--trivial-merge'))).toBe(true);
      expect(printed.calls.some((c) => c.argv.includes('--write-tree'))).toBe(false);

      const exit1 = spy((argv) =>
        sub(argv) === 'merge-tree'
          ? { exitCode: 1, stdout: '', stderr: '', timedOut: false }
          : undefined,
      );
      const s2 = await readRepoWorktrees(F.repo, { ...base, runRead: exit1.fn });
      expect(byPath(s2, F.wt.squashMerged).flags).toMatchObject({
        merged: false,
        dirty: true,
        unpushed: 'unknown',
      });
    },
    LONG,
  );

  it(
    'trivial-merge misses a squash merge whose file main edited again (safe side)',
    async () => {
      const fx = await GitFixture.create('cdu-wts-later-');
      try {
        const repo = await fx.repo('later-repo');
        await fx.commit(repo, 'lines', { 'f.txt': '1\n2\n3\n4\n5\n6\n7\n8\n' });
        await fx.bareOrigin(repo, 'later-origin.git');
        const wt = fx.addWorktree(repo, 'later-squash', 'squash');
        await fx.commit(wt, 'edit line 2', { 'f.txt': '1\nX\n3\n4\n5\n6\n7\n8\n' });
        fx.git(wt, ['push', '-q', 'origin', 'squash']);
        fx.git(repo, ['merge', '-q', '--squash', 'squash']);
        fx.git(repo, ['commit', '-q', '-m', 'squash merge']);
        await fx.commit(repo, 'edit line 8', { 'f.txt': '1\nX\n3\n4\n5\n6\n7\nY\n' });
        fx.git(repo, ['push', '-q', 'origin', 'main']);
        const ctx = { ...base, gitPath: fx.gitPath };
        const trivial = await readRepoWorktrees(repo, ctx);
        expect(byPath(trivial, wt).flags.merged).toBe(false);
        const writeTree = await readRepoWorktrees(repo, { ...ctx, squashStrategy: 'write-tree' });
        expect(byPath(writeTree, wt).flags.merged).toBe(true);
      } finally {
        await fx.cleanup();
      }
    },
    LONG,
  );

  it(
    'a real conflicting merge-tree is not merged',
    async () => {
      const s = await readRepoWorktrees(F.repo, base);
      // The merging branch conflicts with main on conflict.txt.
      expect(byPath(s, F.wt.merging).flags.merged).toBe(false);
      expect(byPath(s, F.wt.merging).readFailed).toBe(false);
    },
    LONG,
  );

  it(
    'a first stdout line that is not an OID is not merged',
    async () => {
      const { fn } = spy((argv) =>
        sub(argv) === 'merge-tree'
          ? { exitCode: 0, stdout: 'warning: hello\n', stderr: '', timedOut: false }
          : undefined,
      );
      const s = await readRepoWorktrees(F.repo, {
        ...base,
        squashStrategy: 'write-tree',
        runRead: fn,
      });
      const w = byPath(s, F.wt.squashMerged);
      expect(w.flags.merged).toBe(false);
      expect(w.flags.dirty).toBe(true);
      expect(w.flags.unpushed).toBe('unknown');
    },
    LONG,
  );

  it(
    'write-tree: merge-tree writes to the scratch dir with the repo objects as alternate',
    async () => {
      const { fn, calls } = spy();
      await readRepoWorktrees(F.repo, { ...base, squashStrategy: 'write-tree', runRead: fn });
      const mt = calls.filter((c) => sub(c.argv) === 'merge-tree');
      expect(mt.length).toBeGreaterThan(0);
      for (const c of mt) {
        expect(c.argv).toContain('--write-tree');
        expect(path.basename(c.env?.GIT_OBJECT_DIRECTORY ?? '')).toMatch(/^cdu-mt-/);
        expect(c.env?.GIT_ALTERNATE_OBJECT_DIRECTORIES).toBe(path.join(F.repo, '.git', 'objects'));
      }
    },
    LONG,
  );

  it(
    'trivial-merge passes no object env',
    async () => {
      const { fn, calls } = spy();
      await readRepoWorktrees(F.repo, { ...base, runRead: fn });
      for (const c of calls) expect(c.env).toBeUndefined();
    },
    LONG,
  );
});

describe('fail closed on per-worktree read errors', () => {
  const failures: [string, CommandResult | 'throw'][] = [
    ['timeout', { exitCode: null, stdout: '', stderr: '', timedOut: true }],
    ['error exit', { exitCode: 128, stdout: '', stderr: 'fatal', timedOut: false }],
    ['spawn error', 'throw'],
  ];
  const reads: [string, (argv: readonly string[], wt: string, head: string) => boolean][] = [
    ['status', (a, wt) => a[1] === wt && sub(a) === 'status'],
    ['rev-parse --git-path', (a, wt) => a[1] === wt && sub(a) === 'rev-parse'],
    ['merge-base', (a, _wt, head) => sub(a) === 'merge-base' && a.includes(head)],
    ['rev-list', (a, _wt, head) => sub(a) === 'rev-list' && a.includes(head)],
    ['log', (a, _wt, head) => sub(a) === 'log' && a.includes(head)],
  ];

  for (const [readName, match] of reads) {
    for (const [failName, result] of failures) {
      it(
        `${readName} ${failName}`,
        async () => {
          const wt = F.wt.merged;
          const head = F.fx.git(wt, ['rev-parse', 'HEAD']);
          const { fn } = spy((argv) => (match(argv, wt, head) ? result : undefined));
          const s = await readRepoWorktrees(F.repo, { ...base, runRead: fn });
          const w = byPath(s, wt);
          expect(w.readFailed).toBe(true);
          expect(w.flags).toMatchObject({ dirty: true, merged: false, unpushed: 'unknown' });
          // Other worktrees are unaffected.
          expect(byPath(s, F.wt.squashMerged).flags.merged).toBe(true);
        },
        LONG,
      );
    }
  }

  for (const strategy of ['trivial-merge', 'write-tree'] as const) {
    for (const [failName, result] of failures) {
      it(
        `merge-tree (${strategy}) ${failName}`,
        async () => {
          const { fn } = spy((argv) => (sub(argv) === 'merge-tree' ? result : undefined));
          const s = await readRepoWorktrees(F.repo, {
            ...base,
            squashStrategy: strategy,
            runRead: fn,
          });
          expect(byPath(s, F.wt.squashMerged).flags).toMatchObject({
            dirty: true,
            merged: false,
            unpushed: 'unknown',
          });
        },
        LONG,
      );
    }
  }

  it(
    'a for-each-ref failure fails every worktree closed',
    async () => {
      const { fn } = spy((argv) => (sub(argv) === 'for-each-ref' ? 'throw' : undefined));
      const s = await readRepoWorktrees(F.repo, { ...base, runRead: fn });
      for (const w of s.worktrees) {
        expect(w.flags).toMatchObject({ dirty: true, merged: false, unpushed: 'unknown' });
      }
    },
    LONG,
  );

  it(
    'an unreadable worktree list throws',
    async () => {
      const { fn } = spy((argv) =>
        sub(argv) === 'worktree'
          ? { exitCode: null, stdout: '', stderr: '', timedOut: true }
          : undefined,
      );
      await expect(readRepoWorktrees(F.repo, { ...base, runRead: fn })).rejects.toThrow(
        /worktree list/,
      );
    },
    LONG,
  );
});

async function snapshotTree(root: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  async function walk(dir: string): Promise<void> {
    for (const name of (await readdir(dir)).sort()) {
      const p = path.join(dir, name);
      const st = await lstat(p);
      out.set(path.relative(root, p), `${st.isDirectory() ? 'd' : 'f'}:${st.size}:${st.mtimeMs}`);
      if (st.isDirectory()) await walk(p);
    }
  }
  const st = await lstat(root);
  out.set('.', `d:${st.mtimeMs}`);
  await walk(root);
  return out;
}

describe('read-only guarantee', () => {
  it(
    'leaves the whole .git tree untouched (paths, sizes, mtimes)',
    async () => {
      const gitDir = path.join(F.repo, '.git');
      const before = await snapshotTree(gitDir);
      const { fn, calls } = spy();
      const s = await readRepoWorktrees(F.repo, { ...base, runRead: fn });
      const after = await snapshotTree(gitDir);
      expect([...after.entries()]).toEqual([...before.entries()]);
      // The squash path really ran.
      expect(s.squashCheck).toBe(true);
      expect(calls.some((c) => sub(c.argv) === 'merge-tree')).toBe(true);
      expect(byPath(s, F.wt.squashMerged).flags.merged).toBe(true);
    },
    LONG,
  );

  it(
    'write-tree adds no files to the repo and removes its scratch dir',
    async () => {
      const gitDir = path.join(F.repo, '.git');
      const shape = (m: Map<string, string>): string[][] =>
        [...m.entries()].map(([k, v]) => [k, v.split(':').slice(0, 2).join(':')]);
      const before = await snapshotTree(gitDir);
      const { fn, calls } = spy();
      await readRepoWorktrees(F.repo, { ...base, squashStrategy: 'write-tree', runRead: fn });
      const after = await snapshotTree(gitDir);
      // Paths and sizes match. Object mtimes may move: git freshens objects that already
      // exist in an alternate, which is why 'trivial-merge' is the default.
      expect(shape(after)).toEqual(shape(before));
      const scratch = calls.find((c) => sub(c.argv) === 'merge-tree')?.env?.GIT_OBJECT_DIRECTORY;
      expect(scratch).toBeDefined();
      expect(existsSync(scratch as string)).toBe(false);
    },
    LONG,
  );
});

describe('volumeMounted', () => {
  it(
    'is false for a prunable worktree on a simulated unmounted volume',
    async () => {
      const fx = await GitFixture.create('cdu-wts-vol-');
      try {
        const repo = await fx.repo('vol-repo');
        const volumesRoot = path.join(fx.root, 'Volumes');
        await mkdir(path.join(volumesRoot, 'External'), { recursive: true });
        const wt = path.join(volumesRoot, 'External', 'wt');
        fx.git(repo, ['worktree', 'add', '-q', '-b', 'ext', wt]);
        await rm(path.join(volumesRoot, 'External'), { recursive: true, force: true });

        const s = await readRepoWorktrees(repo, { ...base, gitPath: fx.gitPath, volumesRoot });
        const w = byPath(s, wt);
        expect(w.flags).toMatchObject({ prunable: true, missing: true });
        expect(w.volumeMounted).toBe(false);
        expect(toFreshStatus(w).volumeMounted).toBe(false);
        expect(byPath(s, repo).volumeMounted).toBe(true);
      } finally {
        await fx.cleanup();
      }
    },
    LONG,
  );

  it('is false when the volume dir exists on the same device (not a mount point)', async () => {
    const root = await realpath(F.fx.root);
    const volumesRoot = path.join(root, 'FakeVolumes');
    await mkdir(path.join(volumesRoot, 'Disk', 'x'), { recursive: true });
    expect(await isVolumeMounted(path.join(volumesRoot, 'Disk', 'x'), volumesRoot)).toBe(false);
    expect(await isVolumeMounted(path.join(volumesRoot, 'Gone', 'x'), volumesRoot)).toBe(false);
    expect(await isVolumeMounted('/Users/someone/dev/x', volumesRoot)).toBe(true);
    await rm(volumesRoot, { recursive: true, force: true });
  });
});

describe('fingerprint', () => {
  const flags = {
    primary: false,
    merged: false,
    dirty: true,
    unpushed: 0,
    detached: false,
    locked: false,
    prunable: false,
    missing: false,
    stale: false,
  } as const;

  it('changes with dirtyFileCount and operationInProgress', () => {
    const a = worktreeFingerprint('/wt', 'a'.repeat(40), { ...flags }, 1, null);
    expect(worktreeFingerprint('/wt', 'a'.repeat(40), { ...flags }, 1, null)).toBe(a);
    expect(worktreeFingerprint('/wt', 'a'.repeat(40), { ...flags }, 2, null)).not.toBe(a);
    expect(worktreeFingerprint('/wt', 'a'.repeat(40), { ...flags }, 1, 'merge')).not.toBe(a);
    expect(worktreeFingerprint('/wt', 'b'.repeat(40), { ...flags }, 1, null)).not.toBe(a);
    expect(
      worktreeFingerprint('/wt', 'a'.repeat(40), { ...flags, locked: true }, 1, null),
    ).not.toBe(a);
    expect(worktreeFingerprint('/wt2', 'a'.repeat(40), { ...flags }, 1, null)).not.toBe(a);
  });

  it('ignores the clock-dependent stale flag and still tracks every other flag', () => {
    const a = worktreeFingerprint('/wt', 'a'.repeat(40), { ...flags }, 1, null);
    expect(worktreeFingerprint('/wt', 'a'.repeat(40), { ...flags, stale: true }, 1, null)).toBe(a);
    const changed: Partial<WorktreeFlags>[] = [
      { primary: true },
      { merged: true },
      { dirty: false },
      { unpushed: 3 },
      { unpushed: 'unknown' },
      { detached: true },
      { locked: true },
      { prunable: true },
      { missing: true },
    ];
    for (const patch of changed) {
      expect(worktreeFingerprint('/wt', 'a'.repeat(40), { ...flags, ...patch }, 1, null)).not.toBe(
        a,
      );
    }
  });

  it(
    'stays the same on a real worktree when only the stale threshold is crossed',
    async () => {
      const at = Date.now();
      // Unpushed commits: not merged, so staleness applies; touched just now by the fixture.
      const fresh = byPath(await readRepoWorktrees(F.repo, { ...base, now: at }), F.wt.unpushed);
      const later = byPath(
        await readRepoWorktrees(F.repo, { ...base, now: at + 400 * 86_400_000 }),
        F.wt.unpushed,
      );
      expect(fresh.flags.merged).toBe(false);
      expect(fresh.flags.stale).not.toBe(later.flags.stale);
      expect(later.flags.stale).toBe(true);
      expect(later.fingerprint).toBe(fresh.fingerprint);
    },
    LONG,
  );

  it(
    'changes on a real worktree when another file becomes dirty',
    async () => {
      const first = byPath(await readRepoWorktrees(F.repo, base), F.wt.dirty);
      const extra = path.join(F.wt.dirty, 'another.txt');
      await writeFile(extra, 'x');
      try {
        const second = byPath(await readRepoWorktrees(F.repo, base), F.wt.dirty);
        expect(second.dirtyFileCount).toBe(first.dirtyFileCount + 1);
        expect(second.fingerprint).not.toBe(first.fingerprint);
      } finally {
        await rm(extra, { force: true });
      }
    },
    LONG,
  );
});

describe('git version helpers', () => {
  it('parses and gates on 2.38', () => {
    expect(parseGitVersion('git version 2.39.5 (Apple Git-154)')).toEqual({
      major: 2,
      minor: 39,
      patch: 5,
    });
    expect(supportsSquashCheck(parseGitVersion('2.38.0'))).toBe(true);
    expect(supportsSquashCheck(parseGitVersion('git version 2.37.9'))).toBe(false);
    expect(supportsSquashCheck(parseGitVersion('3.0'))).toBe(true);
    expect(supportsSquashCheck(parseGitVersion('nonsense'))).toBe(false);
    expect(supportsSquashCheck(null)).toBe(false);
  });
});
