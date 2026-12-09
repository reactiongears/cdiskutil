import { execFileSync } from 'node:child_process';
import { existsSync, type Dir, type Dirent, type PathLike, type Stats } from 'node:fs';
import {
  lstat,
  mkdir,
  opendir,
  readFile,
  realpath,
  rename,
  rm,
  statfs,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildGitReadArgv } from '@node/exec/command-policy';
import type { GitReadFn } from '@node/fs/build-dir-candidates';
import { GitFixture } from '../../../../tests/fixtures/git-fixture';
import { clearBuildDirs, type BuildDirResult } from '../build-dirs';
import {
  createExecutionPermit,
  PermitError,
  registerGrant,
  revokePermit,
  type ExecutionPermit,
} from '../execution-permit';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    lstat: vi.fn(actual.lstat),
    opendir: vi.fn(actual.opendir),
    realpath: vi.fn(actual.realpath),
    rm: vi.fn(actual.rm),
    unlink: vi.fn(actual.unlink),
    statfs: vi.fn(actual.statfs),
  };
});

const fsSpies = [lstat, opendir, realpath, rm, unlink, statfs].map((fn) => vi.mocked(fn));
const actualFs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');

let runCounter = 0;
function freshPermit(): ExecutionPermit {
  const grant = { planId: `bd-plan-${++runCounter}` };
  registerGrant(grant);
  return createExecutionPermit(grant, `bd-run-${runCounter}`);
}

/**
 * A git read runner that enforces the production read allowlist (buildGitReadArgv) but runs
 * with an isolated config, so the developer's global excludes cannot change the outcome.
 */
function makeRunRead(fx: GitFixture): GitReadFn & { calls: string[][] } {
  const calls: string[][] = [];
  const fn = async (argv: readonly string[]) => {
    calls.push([...argv]);
    const finalArgv = buildGitReadArgv(argv);
    try {
      const stdout = execFileSync(fx.gitPath, finalArgv, {
        env: {
          HOME: fx.root,
          PATH: '/usr/bin:/bin',
          LANG: 'C',
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_OPTIONAL_LOCKS: '0',
        },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      return { exitCode: 0, stdout };
    } catch (err) {
      const e = err as { status?: number | null; stdout?: string };
      return { exitCode: e.status ?? 1, stdout: e.stdout ?? '' };
    }
  };
  return Object.assign(fn, { calls });
}

async function put(file: string, content = 'x'): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content);
}

function byRel(results: BuildDirResult[], rel: string): BuildDirResult | undefined {
  return results.find((r) => r.relPath === rel);
}

let fx: GitFixture;
let primary: string;
let wt: string;
let runRead: ReturnType<typeof makeRunRead>;

beforeEach(async () => {
  fx = await GitFixture.create('cdu-bd-');
  primary = await fx.repo('primary');
  await fx.commit(primary, 'setup', {
    // `build` is deliberately not ignored. Patterns without a trailing slash also ignore
    // a symlink of that name.
    '.gitignore': 'node_modules\ndist\n.next\n.turbo\ncoverage\n',
    'package.json': JSON.stringify({
      name: 'fx',
      workspaces: ['packages/*', '.claude/worktrees/*'],
    }),
    'packages/a/index.js': 'module.exports = 1;\n',
  });
  wt = fx.addWorktree(primary, 'wt', 'feat');
  await put(path.join(wt, 'node_modules/pkg/index.js'), 'a'.repeat(64 * 1024));
  await put(path.join(wt, 'dist/out.js'), 'out');
  await put(path.join(wt, '.next/cache.bin'), 'cache');
  await put(path.join(wt, 'packages/a/node_modules/dep/index.js'), 'dep');
  runRead = makeRunRead(fx);
  for (const spy of fsSpies) spy.mockClear();
});

afterEach(async () => {
  vi.mocked(lstat).mockImplementation(actualFs.lstat);
  vi.mocked(opendir).mockImplementation(actualFs.opendir);
  await fx.cleanup();
});

describe('permit', () => {
  it('throws before any fs or git access without a valid permit', async () => {
    const lookAlike = Object.freeze({ runId: 'forged' }) as unknown as ExecutionPermit;
    await expect(
      clearBuildDirs(lookAlike, wt, [path.join(wt, 'dist')], { runRead }),
    ).rejects.toBeInstanceOf(PermitError);

    const revoked = freshPermit();
    revokePermit(revoked);
    await expect(
      clearBuildDirs(revoked, wt, [path.join(wt, 'dist')], { runRead }),
    ).rejects.toBeInstanceOf(PermitError);

    for (const spy of fsSpies) expect(spy).not.toHaveBeenCalled();
    expect(runRead.calls).toEqual([]);
    expect(existsSync(path.join(wt, 'dist/out.js'))).toBe(true);
  });

  it('skips the remaining dirs as cancelled once the permit is revoked mid-run', async () => {
    const permit = freshPermit();
    const res = await clearBuildDirs(permit, wt, [path.join(wt, 'dist'), path.join(wt, '.next')], {
      runRead,
      beforeRecheck: () => revokePermit(permit),
    });
    // Revoked during the first target's re-check window: the first target still had a live
    // permit at its liveness check, the second did not.
    expect(byRel(res.results, '.next')?.status).toBe('skipped_cancelled');
    expect(existsSync(path.join(wt, '.next/cache.bin'))).toBe(true);
  });
});

describe('clearing', () => {
  it('removes confirmed real build dirs and reports a statfs delta', async () => {
    const res = await clearBuildDirs(
      freshPermit(),
      wt,
      [path.join(wt, 'node_modules'), path.join(wt, 'packages/a/node_modules')],
      { runRead },
    );
    expect(res.refused).toBeUndefined();
    expect(byRel(res.results, 'node_modules')).toMatchObject({ status: 'removed', kind: 'dir' });
    expect(byRel(res.results, 'packages/a/node_modules')).toMatchObject({ status: 'removed' });
    expect(existsSync(path.join(wt, 'node_modules'))).toBe(false);
    expect(existsSync(path.join(wt, 'packages/a/node_modules'))).toBe(false);
    expect(typeof res.measuredFreedBytes).toBe('number');
    expect(res.measuredFreedBytes).toBeGreaterThanOrEqual(0);
    // Tracked package content is untouched.
    expect(existsSync(path.join(wt, 'packages/a/index.js'))).toBe(true);
  });

  it('deletes only the intersection of fresh candidates and confirmed paths', async () => {
    const res = await clearBuildDirs(
      freshPermit(),
      wt,
      [path.join(wt, 'dist'), path.join(wt, 'coverage')],
      { runRead },
    );
    expect(byRel(res.results, 'dist')?.status).toBe('removed');
    // Confirmed but not present: nothing to do.
    expect(byRel(res.results, 'coverage')?.status).toBe('already_gone');
    // Fresh candidates that were not confirmed are untouched and not reported.
    expect(existsSync(path.join(wt, 'node_modules/pkg/index.js'))).toBe(true);
    expect(existsSync(path.join(wt, '.next/cache.bin'))).toBe(true);
    expect(byRel(res.results, 'node_modules')).toBeUndefined();
    expect(vi.mocked(rm).mock.calls.map((c) => c[0])).toEqual([path.join(wt, 'dist')]);
  });

  it('refuses confirmed paths that are not allowlisted build-dir locations', async () => {
    await put(path.join(wt, 'src/node_modules/x.js'));
    const confirmed = [
      path.join(wt, 'src'),
      path.join(wt, 'src/node_modules'),
      path.join(primary, 'dist'),
      `${wt}/../wt/dist`,
      'dist',
      wt,
    ];
    const res = await clearBuildDirs(freshPermit(), wt, confirmed, { runRead });
    expect(res.results).toHaveLength(confirmed.length);
    const invalid = res.results.filter((r) => r.reason === 'invalid_path').length;
    const notCandidate = res.results.filter((r) => r.reason === 'not_candidate').length;
    // src/node_modules maps to an allowlisted name but `src` is not a package root.
    expect(invalid).toBe(5);
    expect(notCandidate).toBe(1);
    expect(vi.mocked(rm)).not.toHaveBeenCalled();
    expect(existsSync(path.join(wt, 'src/node_modules/x.js'))).toBe(true);
    expect(existsSync(path.join(wt, 'dist/out.js'))).toBe(true);
  });

  it('skips a build dir that contains a tracked file', async () => {
    await put(path.join(wt, 'dist/keep.js'), 'tracked');
    fx.git(wt, ['add', '-f', 'dist/keep.js']);
    fx.git(wt, ['commit', '-q', '-m', 'track dist file']);
    const res = await clearBuildDirs(freshPermit(), wt, [path.join(wt, 'dist')], { runRead });
    expect(byRel(res.results, 'dist')).toMatchObject({
      status: 'skipped_blocked',
      reason: 'tracked',
    });
    expect(existsSync(path.join(wt, 'dist/keep.js'))).toBe(true);
    expect(existsSync(path.join(wt, 'dist/out.js'))).toBe(true);
  });

  it('skips a build dir that contains untracked, non-ignored work', async () => {
    await put(path.join(wt, 'build/notes.md'), 'my notes');
    const res = await clearBuildDirs(freshPermit(), wt, [path.join(wt, 'build')], { runRead });
    expect(byRel(res.results, 'build')).toMatchObject({
      status: 'skipped_blocked',
      reason: 'untracked',
    });
    expect(await readFile(path.join(wt, 'build/notes.md'), 'utf8')).toBe('my notes');
  });

  it('only unlinks a symlinked node_modules and leaves its target intact', async () => {
    const target = path.join(fx.root, 'shared-node-modules');
    await put(path.join(target, 'dep/index.js'), 'shared');
    await rm(path.join(wt, 'node_modules'), { recursive: true });
    await symlink(target, path.join(wt, 'node_modules'));
    vi.mocked(rm).mockClear();

    const res = await clearBuildDirs(freshPermit(), wt, [path.join(wt, 'node_modules')], {
      runRead,
    });
    expect(byRel(res.results, 'node_modules')).toMatchObject({
      status: 'removed',
      kind: 'symlink',
    });
    expect(existsSync(path.join(wt, 'node_modules'))).toBe(false);
    expect(await readFile(path.join(target, 'dep/index.js'), 'utf8')).toBe('shared');
    expect(vi.mocked(unlink)).toHaveBeenCalledWith(path.join(wt, 'node_modules'));
    expect(vi.mocked(rm)).not.toHaveBeenCalled();
  });

  it('refuses a dir that resolves outside the worktree root', async () => {
    const outside = path.join(fx.root, 'outside-pkg');
    await put(path.join(outside, 'dist/precious.txt'), 'precious');
    await symlink(outside, path.join(wt, 'packages/escape'));
    const res = await clearBuildDirs(freshPermit(), wt, [path.join(wt, 'packages/escape/dist')], {
      runRead,
    });
    expect(byRel(res.results, 'packages/escape/dist')).toMatchObject({
      status: 'skipped_blocked',
      reason: 'outside_root',
    });
    expect(await readFile(path.join(outside, 'dist/precious.txt'), 'utf8')).toBe('precious');
    expect(vi.mocked(rm)).not.toHaveBeenCalled();
  });

  it('leaves a nested worktree under .claude/worktrees untouched', async () => {
    const inner = path.join(wt, '.claude/worktrees/inner');
    await mkdir(path.dirname(inner), { recursive: true });
    fx.git(primary, ['worktree', 'add', '-q', '-b', 'inner', inner]);
    await put(path.join(inner, 'node_modules/dep/index.js'), 'inner');

    const res = await clearBuildDirs(
      freshPermit(),
      wt,
      [path.join(inner, 'node_modules'), path.join(wt, 'node_modules')],
      { runRead },
    );
    expect(byRel(res.results, '.claude/worktrees/inner/node_modules')).toMatchObject({
      status: 'skipped_blocked',
      reason: 'nested_worktree',
    });
    expect(existsSync(path.join(inner, 'node_modules/dep/index.js'))).toBe(true);
    expect(existsSync(path.join(inner, 'README.md'))).toBe(true);
    // The worktree's own node_modules is still cleared.
    expect(byRel(res.results, 'node_modules')?.status).toBe('removed');
  });

  it('refuses a build dir that contains another worktree root', async () => {
    const inner = path.join(wt, 'dist/inner');
    fx.git(primary, ['worktree', 'add', '-q', '-b', 'in-dist', inner]);
    const res = await clearBuildDirs(freshPermit(), wt, [path.join(wt, 'dist')], { runRead });
    expect(byRel(res.results, 'dist')).toMatchObject({
      status: 'skipped_blocked',
      reason: 'nested_worktree',
    });
    expect(existsSync(path.join(inner, 'README.md'))).toBe(true);
  });
});

describe('root refusals', () => {
  async function expectRefused(root: string, reason: string, homeDir?: string): Promise<void> {
    const res = await clearBuildDirs(
      freshPermit(),
      root,
      [path.join(root, 'node_modules'), path.join(root, 'dist')],
      { runRead, ...(homeDir !== undefined ? { homeDir } : {}) },
    );
    expect(res.refused).toBe(reason);
    expect(res.results).toEqual([]);
    expect(vi.mocked(rm)).not.toHaveBeenCalled();
    expect(vi.mocked(unlink)).not.toHaveBeenCalled();
  }

  it('refuses $HOME', async () => {
    await expectRefused(wt, 'home', wt);
    expect(existsSync(path.join(wt, 'node_modules/pkg/index.js'))).toBe(true);
  });

  it('refuses a root that contains $HOME', async () => {
    await expectRefused(wt, 'home', path.join(wt, 'packages/a'));
  });

  it("refuses '/'", async () => {
    await expectRefused('/', 'filesystem_root');
  });

  it('refuses the primary checkout', async () => {
    await put(path.join(primary, 'node_modules/pkg/index.js'));
    await expectRefused(primary, 'primary');
    expect(existsSync(path.join(primary, 'node_modules/pkg/index.js'))).toBe(true);
  });

  it('refuses a symlinked root', async () => {
    const link = path.join(fx.root, 'wt-link');
    await symlink(wt, link);
    await expectRefused(link, 'root_symlink');
    expect(existsSync(path.join(wt, 'node_modules/pkg/index.js'))).toBe(true);
  });

  it('refuses a subdirectory that is not the worktree root', async () => {
    await expectRefused(path.join(wt, 'packages/a'), 'not_worktree_root');
    expect(existsSync(path.join(wt, 'packages/a/node_modules/dep/index.js'))).toBe(true);
  });

  it('refuses a relative or unclean root path', async () => {
    await expectRefused('wt', 'invalid_path');
    await expectRefused(`${wt}/`, 'invalid_path');
  });
});

describe('re-check immediately before removal', () => {
  it('does not recurse into a dir swapped for a symlink after the initial check', async () => {
    const victim = path.join(fx.root, 'victim');
    await put(path.join(victim, 'precious.txt'), 'precious');
    const dist = path.join(wt, 'dist');

    const res = await clearBuildDirs(freshPermit(), wt, [dist], {
      runRead,
      beforeRecheck: async (abs) => {
        if (abs !== dist) return;
        await rm(dist, { recursive: true });
        await symlink(victim, dist);
        vi.mocked(rm).mockClear();
      },
    });
    expect(byRel(res.results, 'dist')?.status).toBe('skipped_changed');
    expect(await readFile(path.join(victim, 'precious.txt'), 'utf8')).toBe('precious');
    expect((await lstat(dist)).isSymbolicLink()).toBe(true);
    expect(vi.mocked(rm)).not.toHaveBeenCalled();
    expect(vi.mocked(unlink)).not.toHaveBeenCalled();
  });

  it('blocks the delete when untracked, non-ignored work appears after the initial check', async () => {
    const build = path.join(wt, 'build');
    await mkdir(build, { recursive: true });

    const res = await clearBuildDirs(freshPermit(), wt, [build], {
      runRead,
      beforeRecheck: async (abs) => {
        if (abs === build) await writeFile(path.join(build, 'new-work.ts'), 'export {};\n');
      },
    });
    expect(byRel(res.results, 'build')).toMatchObject({
      status: 'skipped_changed',
      reason: 'untracked',
    });
    expect(existsSync(path.join(build, 'new-work.ts'))).toBe(true);
    expect(vi.mocked(rm)).not.toHaveBeenCalled();
  });

  it('skips a dir replaced by a different dir after the initial check', async () => {
    const next = path.join(wt, '.next');
    const res = await clearBuildDirs(freshPermit(), wt, [next], {
      runRead,
      beforeRecheck: async (abs) => {
        if (abs !== next) return;
        // Keep the old dir alive so the new one cannot reuse its inode.
        await rename(next, path.join(wt, 'next-old'));
        await put(path.join(next, 'fresh.bin'), 'fresh');
      },
    });
    expect(byRel(res.results, '.next')).toMatchObject({
      status: 'skipped_changed',
      reason: 'changed',
    });
    expect(existsSync(path.join(next, 'fresh.bin'))).toBe(true);
    expect(vi.mocked(rm)).not.toHaveBeenCalled();
  });

  it('reports already_gone when the dir disappears before the re-check', async () => {
    const dist = path.join(wt, 'dist');
    const res = await clearBuildDirs(freshPermit(), wt, [dist], {
      runRead,
      beforeRecheck: async (abs) => {
        if (abs === dist) await rm(dist, { recursive: true });
      },
    });
    expect(byRel(res.results, 'dist')?.status).toBe('already_gone');
  });
});

describe('nested mounts', () => {
  /** Makes lstat report another device for exactly one path, as a mount point would. */
  function mountAt(mountPoint: string): void {
    vi.mocked(lstat).mockImplementation((async (p: PathLike) => {
      const st = await actualFs.lstat(p);
      if (String(p) !== mountPoint) return st;
      return Object.create(st, { dev: { value: st.dev + 1 } }) as Stats;
    }) as typeof lstat);
  }

  function dirDirent(name: string): Dirent {
    const no = () => false;
    return {
      name,
      isDirectory: () => true,
      isFile: no,
      isSymbolicLink: no,
      isFIFO: no,
      isSocket: no,
      isCharacterDevice: no,
      isBlockDevice: no,
    } as unknown as Dirent;
  }

  it('refuses a build dir with a mount nested inside it and deletes nothing in it', async () => {
    const realWt = await realpath(wt);
    const mountPoint = path.join(realWt, 'node_modules/@scope/pkg/mnt');
    await put(path.join(mountPoint, 'foreign.txt'), 'not ours');
    mountAt(mountPoint);

    const res = await clearBuildDirs(
      freshPermit(),
      wt,
      [path.join(wt, 'node_modules'), path.join(wt, 'dist')],
      { runRead },
    );
    expect(byRel(res.results, 'node_modules')).toMatchObject({
      status: 'skipped_blocked',
      reason: 'nested_mount',
      kind: 'dir',
    });
    expect(await readFile(path.join(mountPoint, 'foreign.txt'), 'utf8')).toBe('not ours');
    expect(existsSync(path.join(wt, 'node_modules/pkg/index.js'))).toBe(true);
    // A same-device dir in the same run is still cleared.
    expect(byRel(res.results, 'dist')?.status).toBe('removed');
    expect(existsSync(path.join(wt, 'dist'))).toBe(false);
    expect(vi.mocked(rm).mock.calls.map((c) => c[0])).toEqual([path.join(realWt, 'dist')]);
  });

  it('walks every same-device dir and still removes the tree', async () => {
    await put(path.join(wt, 'node_modules/a/b/c/d/deep.js'), 'deep');
    const outside = path.join(fx.root, 'linked-elsewhere');
    await put(path.join(outside, 'keep.txt'), 'keep');
    // A symlinked dir is never followed by the walk (nor by fs.rm), so it does not block.
    await symlink(outside, path.join(wt, 'node_modules/linked'));
    // Even if its target sits on another device.
    mountAt(outside);

    const res = await clearBuildDirs(freshPermit(), wt, [path.join(wt, 'node_modules')], {
      runRead,
    });
    expect(byRel(res.results, 'node_modules')?.status).toBe('removed');
    expect(existsSync(path.join(wt, 'node_modules'))).toBe(false);
    expect(await readFile(path.join(outside, 'keep.txt'), 'utf8')).toBe('keep');
    expect(vi.mocked(opendir)).toHaveBeenCalled();
  });

  it('refuses when the walk exceeds its entry cap', async () => {
    const res = await clearBuildDirs(freshPermit(), wt, [path.join(wt, 'node_modules')], {
      runRead,
      walkEntryCap: 1,
    });
    expect(byRel(res.results, 'node_modules')).toMatchObject({
      status: 'skipped_blocked',
      reason: 'walk_limit',
    });
    expect(existsSync(path.join(wt, 'node_modules/pkg/index.js'))).toBe(true);
    expect(vi.mocked(rm)).not.toHaveBeenCalled();
  });

  it('refuses an unbounded tree at the cap instead of hanging', async () => {
    const realWt = await realpath(wt);
    const dist = path.join(realWt, 'dist');
    const distSt = await actualFs.lstat(dist);
    // Every dir below dist/d contains one more dir `d`, forever.
    vi.mocked(opendir).mockImplementation((async (p: PathLike) => {
      if (!String(p).startsWith(dist)) return actualFs.opendir(p);
      async function* oneSubdir(): AsyncGenerator<Dirent> {
        yield dirDirent('d');
      }
      return oneSubdir() as unknown as Dir;
    }) as typeof opendir);
    vi.mocked(lstat).mockImplementation((async (p: PathLike) =>
      String(p).startsWith(path.join(dist, 'd')) ? distSt : actualFs.lstat(p)) as typeof lstat);

    const res = await clearBuildDirs(freshPermit(), wt, [path.join(wt, 'dist')], {
      runRead,
      walkEntryCap: 500,
    });
    expect(byRel(res.results, 'dist')).toMatchObject({
      status: 'skipped_blocked',
      reason: 'walk_limit',
    });
    expect(existsSync(path.join(wt, 'dist/out.js'))).toBe(true);
    expect(vi.mocked(rm)).not.toHaveBeenCalled();
  });

  it('refuses when the walk runs out of time', async () => {
    const res = await clearBuildDirs(freshPermit(), wt, [path.join(wt, 'node_modules')], {
      runRead,
      walkTimeBudgetMs: 0,
    });
    expect(byRel(res.results, 'node_modules')).toMatchObject({
      status: 'skipped_blocked',
      reason: 'walk_limit',
    });
    expect(vi.mocked(rm)).not.toHaveBeenCalled();
  });

  it('refuses (fail-closed) when a directory cannot be read during the walk', async () => {
    const realWt = await realpath(wt);
    const locked = path.join(realWt, 'node_modules/pkg');
    vi.mocked(opendir).mockImplementation((async (p: PathLike) => {
      if (String(p) === locked) throw Object.assign(new Error('denied'), { code: 'EACCES' });
      return actualFs.opendir(p);
    }) as typeof opendir);

    const res = await clearBuildDirs(freshPermit(), wt, [path.join(wt, 'node_modules')], {
      runRead,
    });
    expect(byRel(res.results, 'node_modules')).toMatchObject({
      status: 'skipped_blocked',
      reason: 'check_failed',
    });
    expect(existsSync(path.join(wt, 'node_modules/pkg/index.js'))).toBe(true);
    expect(vi.mocked(rm)).not.toHaveBeenCalled();
  });
});
