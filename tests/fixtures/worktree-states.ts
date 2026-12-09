// Builds every spec 4.1 worktree state on top of git-fixture.ts, with real git.
import { rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { GitFixture } from './git-fixture';

export interface WorktreeStatesFixture {
  fx: GitFixture;
  /** Primary checkout of the main fixture repo (has a bare origin). */
  repo: string;
  origin: string;
  /** Linked worktree paths by state (prunable is already deleted). */
  wt: {
    merged: string;
    squashMerged: string;
    dirty: string;
    unpushed: string;
    detached: string;
    locked: string;
    prunable: string;
    merging: string;
    rebasing: string;
    aheadOnly: string;
    behindOnly: string;
    aheadBehind: string;
    goneUpstream: string;
  };
  lockReason: string;
  /** A repo with no remotes and one linked worktree. */
  lonelyRepo: string;
  lonelyWt: string;
  cleanup(): Promise<void>;
}

/** Runs a git command that is expected to fail (e.g. a conflicting merge). */
function gitExpectFail(fx: GitFixture, cwd: string, args: readonly string[]): void {
  try {
    fx.git(cwd, args);
  } catch {
    return;
  }
  throw new Error(`worktree-states: expected git ${args.join(' ')} to fail`);
}

/** Pushes a new commit on top of `branch`'s remote tip without touching any worktree. */
function advanceRemote(fx: GitFixture, repo: string, branch: string, message: string): void {
  const tip = fx.git(repo, ['rev-parse', `refs/remotes/origin/${branch}`]);
  const tree = fx.git(repo, ['rev-parse', `${tip}^{tree}`]);
  const commit = fx.git(repo, ['commit-tree', tree, '-p', tip, '-m', message]);
  fx.git(repo, ['push', '-q', 'origin', `${commit}:refs/heads/${branch}`]);
}

export async function buildWorktreeStates(): Promise<WorktreeStatesFixture> {
  const fx = await GitFixture.create('cdu-wts-');
  try {
    const repo = await fx.repo('main-repo');
    const origin = await fx.bareOrigin(repo);
    const base = fx.git(repo, ['rev-parse', 'HEAD']);

    // Branches that will conflict with main once main touches conflict.txt.
    const merging = fx.addWorktree(repo, 'wt merging', 'merging', base);
    await fx.commit(merging, 'merging side', { 'conflict.txt': 'merging side\n' });
    const rebasing = fx.addWorktree(repo, 'wt-rebasing', 'rebasing', base);
    await fx.commit(rebasing, 'rebasing side', { 'conflict.txt': 'rebasing side\n' });

    // merged: a real merge into main, pushed.
    const merged = fx.addWorktree(repo, 'wt-merged', 'merged');
    await fx.commit(merged, 'merged work', { 'merged.txt': 'merged\n' });
    fx.git(repo, ['merge', '-q', '--no-ff', '-m', 'merge merged', 'merged']);

    // squash-merged: squashed into main; the branch itself was pushed too.
    const squashMerged = fx.addWorktree(repo, 'wt-squash', 'squash');
    await fx.commit(squashMerged, 'squash one', { 'squash.txt': 'one\n' });
    await fx.commit(squashMerged, 'squash two', { 'squash.txt': 'one\ntwo\n' });
    fx.git(squashMerged, ['push', '-q', 'origin', 'squash']);
    fx.git(repo, ['merge', '-q', '--squash', 'squash']);
    fx.git(repo, ['commit', '-q', '-m', 'squash merge']);

    await fx.commit(repo, 'main touches conflict', { 'conflict.txt': 'main side\n' });
    fx.git(repo, ['push', '-q', 'origin', 'main']);
    const mainTip = fx.git(repo, ['rev-parse', 'HEAD']);

    // merge and rebase in progress inside linked worktrees.
    gitExpectFail(fx, merging, ['merge', '-q', 'main']);
    gitExpectFail(fx, rebasing, ['rebase', '-q', 'main']);

    // dirty: one modified tracked file and one untracked file with a space in its name.
    const dirty = fx.addWorktree(repo, 'wt-dirty', 'dirty', mainTip);
    await writeFile(path.join(dirty, 'README.md'), 'changed\n');
    await writeFile(path.join(dirty, 'new file.txt'), 'new\n');

    // unpushed: a local commit on a branch with no upstream.
    const unpushed = fx.addWorktree(repo, 'wt-unpushed', 'unpushed', mainTip);
    await fx.commit(unpushed, 'local only', { 'local.txt': 'local\n' });

    const detached = path.join(fx.root, 'wt-detached');
    fx.git(repo, ['worktree', 'add', '-q', '--detach', detached, mainTip]);

    const lockReason = 'on usb\ndrive with spaces';
    const locked = fx.addWorktree(repo, 'wt-locked', 'locked', mainTip);
    fx.git(repo, ['worktree', 'lock', '--reason', lockReason, locked]);

    const prunable = fx.addWorktree(repo, 'wt-prunable', 'prunable', mainTip);
    await rm(prunable, { recursive: true, force: true });

    // Upstream tracking states.
    const aheadOnly = fx.addWorktree(repo, 'wt-ahead', 'ahead', mainTip);
    fx.git(aheadOnly, ['push', '-q', '-u', 'origin', 'ahead']);
    await fx.commit(aheadOnly, 'ahead 1', { 'ahead.txt': 'a\n' });

    const behindOnly = fx.addWorktree(repo, 'wt-behind', 'behind', mainTip);
    fx.git(behindOnly, ['push', '-q', '-u', 'origin', 'behind']);
    advanceRemote(fx, repo, 'behind', 'remote only');

    const aheadBehind = fx.addWorktree(repo, 'wt-both', 'both', mainTip);
    fx.git(aheadBehind, ['push', '-q', '-u', 'origin', 'both']);
    advanceRemote(fx, repo, 'both', 'remote only');
    await fx.commit(aheadBehind, 'local 1', { 'both.txt': '1\n' });
    await fx.commit(aheadBehind, 'local 2', { 'both.txt': '2\n' });

    const goneUpstream = fx.addWorktree(repo, 'wt-gone', 'gone', mainTip);
    fx.git(goneUpstream, ['push', '-q', '-u', 'origin', 'gone']);
    fx.git(repo, ['push', '-q', 'origin', '--delete', 'gone']);

    // A repo with no remotes.
    const lonelyRepo = await fx.repo('lonely-repo');
    const lonelyWt = fx.addWorktree(lonelyRepo, 'lonely-wt', 'feature');

    return {
      fx,
      repo,
      origin,
      wt: {
        merged,
        squashMerged,
        dirty,
        unpushed,
        detached,
        locked,
        prunable,
        merging,
        rebasing,
        aheadOnly,
        behindOnly,
        aheadBehind,
        goneUpstream,
      },
      lockReason,
      lonelyRepo,
      lonelyWt,
      cleanup: () => fx.cleanup(),
    };
  } catch (err) {
    await fx.cleanup();
    throw err;
  }
}

/**
 * A repo whose default branch is undetectable: its only remote branch is `trunk` and
 * origin/HEAD is removed. Includes a squash-merged worktree.
 */
export async function buildUndetectableDefault(
  fx: GitFixture,
): Promise<{ repo: string; squashMerged: string }> {
  const repo = await fx.repo('trunk-repo', 'trunk');
  await fx.bareOrigin(repo, 'trunk-origin.git', 'origin', 'trunk');
  fx.git(repo, ['remote', 'set-head', 'origin', '-d']);
  const squashMerged = fx.addWorktree(repo, 'trunk-squash', 'squash');
  await fx.commit(squashMerged, 'squash', { 'squash.txt': 'x\n' });
  fx.git(squashMerged, ['push', '-q', 'origin', 'squash']);
  fx.git(repo, ['merge', '-q', '--squash', 'squash']);
  fx.git(repo, ['commit', '-q', '-m', 'squash merge']);
  fx.git(repo, ['push', '-q', 'origin', 'trunk']);
  return { repo, squashMerged };
}
