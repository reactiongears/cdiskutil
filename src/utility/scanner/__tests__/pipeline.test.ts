import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ScanProgressSchema,
  ScanResultSchema,
  type ScanProgress,
  type ScanRequest,
  type ScanResult,
} from '@shared/contracts';
import { createScratchDir, removeScratchDir } from '@node/fs/scratch-dir';
import type { SizeWalkResult } from '@node/fs/size-walk';
import { RepoReadError, type WorktreeGitState } from '@node/git/read-worktree-state';
import { runScanPipeline, type PipelineDeps } from '../pipeline';

const SHA = 'a'.repeat(40);

function wt(realpath: string, overrides: Partial<WorktreeGitState> = {}): WorktreeGitState {
  return {
    path: realpath,
    realpath,
    branch: 'main',
    headSha: SHA,
    flags: {
      primary: false,
      merged: false,
      dirty: false,
      unpushed: 0,
      detached: false,
      locked: false,
      prunable: false,
      missing: false,
      stale: false,
    },
    dirtyFileCount: 0,
    operationInProgress: null,
    lastTouched: 1_700_000_000_000,
    lastTouchedSource: 'head_commit',
    ahead: 0,
    behind: 0,
    volumeMounted: true,
    lockReason: null,
    prunableReason: null,
    readFailed: false,
    fingerprint: `fp:${realpath}`,
    ...overrides,
  };
}

const PARENT = wt('/r/a', {
  flags: { ...wt('/x').flags, primary: true },
});
const NESTED = wt('/r/a/trees/feat', { branch: 'feat' });

function walkResult(totalBytes: number, partial = false): SizeWalkResult {
  return {
    totalBytes,
    breakdown: [{ path: 'src', sizeBytes: Math.floor(totalBytes / 2) }],
    buildDirs: [
      { name: 'node_modules', path: 'node_modules', sizeBytes: Math.floor(totalBytes / 4) },
    ],
    buildDirBytes: Math.floor(totalBytes / 4),
    deniedPaths: [],
    partial,
  };
}

interface Fakes {
  deps: PipelineDeps;
  calls: string[];
  clock: { now: number };
  removed: string[];
  walkArgs: { root: string; excludeRoots: readonly string[]; buildDirRoots: readonly string[] }[];
}

function makeFakes(overrides: Partial<PipelineDeps> = {}): Fakes {
  const calls: string[] = [];
  const removed: string[] = [];
  const walkArgs: Fakes['walkArgs'] = [];
  const clock = { now: 1_800_000_000_000 };
  const deps: PipelineDeps = {
    discoverRepos: async () => {
      calls.push('discover');
      return {
        repos: [{ commonDir: '/r/a/.git', paths: ['/r/a'] }],
        deniedPaths: ['/denied/by/discovery'],
        aborted: false,
      };
    },
    readRepoWorktrees: async () => {
      calls.push('git');
      return {
        commonDir: '/r/a/.git',
        defaultBranch: 'main',
        squashCheck: true,
        worktrees: [PARENT, NESTED],
      };
    },
    sizeWalk: async (root, opts) => {
      calls.push('size');
      walkArgs.push({
        root,
        excludeRoots: opts.excludeRoots ?? [],
        buildDirRoots: opts.buildDirRoots ?? [],
      });
      return walkResult(root === PARENT.realpath ? 1000 : 400);
    },
    listWorkspacePackageRoots: async (root) => (root === PARENT.realpath ? ['packages/a'] : []),
    readDocker: async () => {
      calls.push('docker');
      return {
        info: { state: 'ok', contextName: 'desktop-linux', daemonId: 'd', vmDiskBytes: 5 },
        items: [],
        lastUsed: {},
        dfFailed: false,
      };
    },
    createScratchDir: async () => '/tmp/cdu-mt-fake',
    removeScratchDir: async (dir) => {
      removed.push(dir);
    },
    now: () => clock.now,
    ...overrides,
  };
  return { deps, calls, clock, removed, walkArgs };
}

const REQUEST: ScanRequest = {
  type: 'scan',
  requestId: 'req-1',
  devRoots: ['/r'],
  addedPaths: [],
  staleDays: 14,
  gitPath: '/usr/bin/git',
  dockerPath: '/usr/local/bin/docker',
};

function collect() {
  const progress: ScanProgress[] = [];
  const partials: ScanResult[] = [];
  return {
    progress,
    partials,
    hooks: {
      onProgress: (p: ScanProgress) => progress.push(p),
      onPartial: (r: ScanResult) => partials.push(r),
    },
    phases: () => progress.map((p) => p.phase).filter((p, i, all) => all[i - 1] !== p),
  };
}

const tempRoots: string[] = [];
const savedTmp = process.env['TMPDIR'];
afterEach(async () => {
  if (savedTmp === undefined) delete process.env['TMPDIR'];
  else process.env['TMPDIR'] = savedTmp;
  for (const dir of tempRoots.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe('runScanPipeline', () => {
  it('runs discover, git, size, docker in order and returns a valid final result', async () => {
    const fakes = makeFakes();
    const out = collect();
    const outcome = await runScanPipeline(
      REQUEST,
      out.hooks,
      new AbortController().signal,
      fakes.deps,
    );

    expect(fakes.calls).toEqual(['discover', 'git', 'size', 'size', 'docker']);
    expect(out.phases()).toEqual(['discover', 'git', 'size', 'docker']);
    for (const p of out.progress) expect(ScanProgressSchema.safeParse(p).success).toBe(true);

    expect(outcome.cancelled).toBe(false);
    expect(ScanResultSchema.safeParse(outcome.result).success).toBe(true);
    expect(outcome.result.final).toBe(true);
    expect(outcome.result.error).toBeUndefined();
    expect(outcome.result.docker.state).toBe('ok');
    expect(outcome.result.deniedPaths).toEqual(['/denied/by/discovery']);
    const byPath = Object.fromEntries(outcome.result.worktrees.map((w) => [w.path, w]));
    expect(byPath['/r/a']?.sizeBytes).toBe(1000);
    expect(byPath['/r/a']?.repo).toBe('a');
    expect(byPath['/r/a']?.itemId).toBe('wt:/r/a');
    expect(byPath['/r/a']?.safety.verdict).toBe('Keep'); // primary
    expect(byPath['/r/a/trees/feat']?.sizeBytes).toBe(400);
    expect(byPath['/r/a/trees/feat']?.buildDirs).toHaveLength(1);
    expect(fakes.removed).toEqual(['/tmp/cdu-mt-fake']);
  });

  it('emits a partial snapshot after the git phase with sizes still unknown', async () => {
    const fakes = makeFakes();
    const out = collect();
    await runScanPipeline(REQUEST, out.hooks, new AbortController().signal, fakes.deps);
    expect(out.partials.length).toBeGreaterThanOrEqual(1);
    const first = out.partials[0] as ScanResult;
    expect(first.final).toBe(false);
    expect(first.worktrees).toHaveLength(2);
    expect(first.worktrees.every((w) => w.sizeBytes === null)).toBe(true);
    expect(ScanResultSchema.safeParse(first).success).toBe(true);
  });

  it('passes nested worktree roots as excludeRoots to the parent walk only', async () => {
    const fakes = makeFakes();
    await runScanPipeline(REQUEST, collect().hooks, new AbortController().signal, fakes.deps);
    const parent = fakes.walkArgs.find((a) => a.root === '/r/a');
    const nested = fakes.walkArgs.find((a) => a.root === '/r/a/trees/feat');
    expect(parent?.excludeRoots).toEqual(['/r/a/trees/feat']);
    expect(parent?.buildDirRoots).toEqual(['', 'packages/a']);
    expect(nested?.excludeRoots).toEqual([]);
  });

  it('skips the size walk for unchanged items on the skip list', async () => {
    const fakes = makeFakes();
    const request: ScanRequest = {
      ...REQUEST,
      skip: [
        {
          itemId: 'wt:/r/a',
          fingerprint: PARENT.fingerprint,
          sizeBytes: 777,
          breakdown: [{ path: 'lib', sizeBytes: 5 }],
          buildDirs: [],
        },
        {
          // fingerprint differs: the worktree changed, so it is walked again
          itemId: 'wt:/r/a/trees/feat',
          fingerprint: 'stale-fingerprint',
          sizeBytes: 1,
          breakdown: [],
          buildDirs: [],
        },
      ],
    };
    const outcome = await runScanPipeline(
      request,
      collect().hooks,
      new AbortController().signal,
      fakes.deps,
    );
    expect(fakes.walkArgs.map((a) => a.root)).toEqual(['/r/a/trees/feat']);
    const byPath = Object.fromEntries(outcome.result.worktrees.map((w) => [w.path, w]));
    expect(byPath['/r/a']?.sizeBytes).toBe(777);
    expect(byPath['/r/a']?.breakdown).toEqual([{ path: 'lib', sizeBytes: 5 }]);
    expect(byPath['/r/a/trees/feat']?.sizeBytes).toBe(400);
  });

  it('leaves sizeBytes null for missing worktrees and incomplete walks', async () => {
    const fakes = makeFakes({
      readRepoWorktrees: async () => ({
        commonDir: '/r/a/.git',
        defaultBranch: 'main',
        squashCheck: true,
        worktrees: [wt('/r/gone', { flags: { ...wt('/x').flags, missing: true } }), wt('/r/flaky')],
      }),
      sizeWalk: async () => walkResult(50, true),
    });
    const outcome = await runScanPipeline(
      REQUEST,
      collect().hooks,
      new AbortController().signal,
      fakes.deps,
    );
    expect(outcome.result.worktrees.map((w) => w.sizeBytes)).toEqual([null, null]);
  });

  it('cancel stops the scan before docker and reports cancelled without a failure', async () => {
    const controller = new AbortController();
    const fakes = makeFakes({
      sizeWalk: async () => {
        controller.abort();
        return walkResult(10, true);
      },
    });
    const out = collect();
    const outcome = await runScanPipeline(REQUEST, out.hooks, controller.signal, fakes.deps);
    expect(outcome.cancelled).toBe(true);
    expect(outcome.result.final).toBe(false);
    expect(fakes.calls).not.toContain('docker');
    expect(out.phases()).toEqual(['discover', 'git', 'size']);
    expect(out.progress.some((p) => p.phase === 'failed')).toBe(false);
    expect(fakes.removed).toEqual(['/tmp/cdu-mt-fake']);
  });

  it('does not start when already cancelled', async () => {
    const fakes = makeFakes();
    const controller = new AbortController();
    controller.abort();
    const outcome = await runScanPipeline(REQUEST, collect().hooks, controller.signal, fakes.deps);
    expect(outcome.cancelled).toBe(true);
    expect(fakes.calls).toEqual([]);
    expect(fakes.removed).toEqual(['/tmp/cdu-mt-fake']);
  });

  it('a reader failure emits phase failed with an error code and keeps what was gathered', async () => {
    const fakes = makeFakes({
      sizeWalk: async () => {
        throw new Error('walk exploded');
      },
    });
    const out = collect();
    const outcome = await runScanPipeline(
      REQUEST,
      out.hooks,
      new AbortController().signal,
      fakes.deps,
    );
    const last = out.progress[out.progress.length - 1] as ScanProgress;
    expect(last.phase).toBe('failed');
    expect(last.error).toBe('INTERNAL');
    expect(ScanProgressSchema.safeParse(last).success).toBe(true);
    expect(outcome.cancelled).toBe(false);
    expect(outcome.result.final).toBe(true);
    expect(outcome.result.error).toMatchObject({ code: 'INTERNAL', message: 'walk exploded' });
    expect(outcome.result.worktrees).toHaveLength(2);
    expect(ScanResultSchema.safeParse(outcome.result).success).toBe(true);
    expect(fakes.calls).not.toContain('docker');
  });

  it('fails with TOOL_MISSING when git was not found', async () => {
    const fakes = makeFakes();
    const out = collect();
    const outcome = await runScanPipeline(
      { ...REQUEST, gitPath: null },
      out.hooks,
      new AbortController().signal,
      fakes.deps,
    );
    expect(out.progress[out.progress.length - 1]).toMatchObject({
      phase: 'failed',
      error: 'TOOL_MISSING',
    });
    expect(outcome.result.error?.code).toBe('TOOL_MISSING');
  });

  it('skips a repo whose git state cannot be read and reports it as denied', async () => {
    const fakes = makeFakes({
      readRepoWorktrees: async () => {
        throw new RepoReadError('could not resolve the git common dir');
      },
    });
    const outcome = await runScanPipeline(
      REQUEST,
      collect().hooks,
      new AbortController().signal,
      fakes.deps,
    );
    expect(outcome.result.error).toBeUndefined();
    expect(outcome.result.worktrees).toEqual([]);
    expect(outcome.result.deniedPaths).toContain('/r/a');
    expect(fakes.calls).toContain('docker');
  });

  it('removes the per-scan scratch dir even when a reader throws', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'cdu-pipeline-test-'));
    tempRoots.push(root);
    process.env['TMPDIR'] = root;
    let scratchSeen: string | undefined;
    const fakes = makeFakes({
      createScratchDir,
      removeScratchDir,
      readRepoWorktrees: async (_dir, ctx) => {
        scratchSeen = ctx.scratchDir;
        expect(await readdir(root)).toHaveLength(1);
        throw new Error('git blew up');
      },
    });
    const outcome = await runScanPipeline(
      REQUEST,
      collect().hooks,
      new AbortController().signal,
      fakes.deps,
    );
    expect(outcome.result.error?.code).toBe('INTERNAL');
    expect(scratchSeen).toBeDefined();
    expect(path.basename(scratchSeen as string).startsWith('cdu-mt-')).toBe(true);
    expect(await readdir(root)).toEqual([]);
  });

  it('removes the scratch dir when a hook throws mid-scan', async () => {
    const fakes = makeFakes();
    const removeSpy = vi.spyOn(fakes.deps, 'removeScratchDir');
    await runScanPipeline(
      REQUEST,
      {
        onProgress: () => {
          throw new Error('listener bug');
        },
        onPartial: () => {
          throw new Error('listener bug');
        },
      },
      new AbortController().signal,
      fakes.deps,
    );
    expect(removeSpy).toHaveBeenCalledTimes(1);
  });

  it('throttles in-phase progress to at most 10 per second', async () => {
    const fakes = makeFakes();
    fakes.deps.sizeWalk = async (root, opts) => {
      for (let i = 0; i < 2000; i += 1) {
        fakes.clock.now += 1; // 1 ms per file: 2 s of walking
        opts.onProgress?.(i * 10, `${root}/f${i}`);
      }
      return walkResult(20_000);
    };
    const out = collect();
    await runScanPipeline(REQUEST, out.hooks, new AbortController().signal, { ...fakes.deps });
    const sizeEvents = out.progress.filter((p) => p.phase === 'size');
    // Two walks of 2 s each at <= 10/s, plus the phase-entry event and the closing done/total one.
    expect(sizeEvents.length).toBeLessThanOrEqual(42);
    expect(sizeEvents.length).toBeGreaterThan(5);
  });
});

/** The events of one phase, in the order they were sent. */
function eventsOf(events: readonly ScanProgress[], phase: ScanProgress['phase']): ScanProgress[] {
  return events.filter((p) => p.phase === phase);
}

function isNonDecreasing(values: readonly (number | undefined)[]): boolean {
  return values.every((value, i) => i === 0 || (value ?? 0) >= (values[i - 1] ?? 0));
}

describe('runScanPipeline unit counts', () => {
  function multiRepoFakes(): Fakes {
    const fakes = makeFakes();
    const byRepo: Record<string, WorktreeGitState[]> = {
      '/r/a': [PARENT, NESTED],
      // Only the first worktree of repo c can be measured.
      '/r/c': [
        wt('/r/c'),
        wt('/r/c/gone', { flags: { ...wt('/x').flags, missing: true } }),
        wt('/r/c/unmounted', { volumeMounted: false }),
      ],
    };
    fakes.deps.discoverRepos = async () => ({
      repos: ['/r/a', '/r/b', '/r/c'].map((dir) => ({ commonDir: `${dir}/.git`, paths: [dir] })),
      deniedPaths: [],
      aborted: false,
    });
    fakes.deps.readRepoWorktrees = async (dir) => {
      fakes.clock.now += 150; // past the 100 ms throttle, so every finished repo reports
      const worktrees = byRepo[dir];
      if (worktrees === undefined) throw new RepoReadError('could not resolve the git common dir');
      return { commonDir: `${dir}/.git`, defaultBranch: 'main', squashCheck: true, worktrees };
    };
    fakes.deps.sizeWalk = async (root) => {
      fakes.clock.now += 150;
      return walkResult(root === PARENT.realpath ? 1000 : 400);
    };
    return fakes;
  }

  it('counts repos read in the git phase and worktrees measured in the size phase', async () => {
    const fakes = multiRepoFakes();
    const out = collect();
    const request: ScanRequest = {
      ...REQUEST,
      // The first worktree comes from the cache: it is measured without a walk and still counts.
      skip: [
        {
          itemId: 'wt:/r/a',
          fingerprint: PARENT.fingerprint,
          sizeBytes: 777,
          breakdown: [],
          buildDirs: [],
        },
      ],
    };
    const outcome = await runScanPipeline(
      request,
      out.hooks,
      new AbortController().signal,
      fakes.deps,
    );
    expect(outcome.result.error).toBeUndefined();

    // Three repos were discovered; the unreadable one is done too, it just yields nothing.
    const git = eventsOf(out.progress, 'git');
    expect(new Set(git.map((p) => p.total))).toEqual(new Set([3]));
    expect(git[0]?.done).toBe(0);
    expect(git.at(-1)?.done).toBe(3);
    expect(git.at(-1)?.currentPath).toBeNull();
    expect(isNonDecreasing(git.map((p) => p.done))).toBe(true);
    expect(git.length).toBeGreaterThan(2); // it climbed in steps, not just 0 then 3

    // Of five worktrees, the missing and the unmounted one have nothing on disk to measure.
    const size = eventsOf(out.progress, 'size');
    expect(new Set(size.map((p) => p.total))).toEqual(new Set([3]));
    expect(size[0]?.done).toBe(0);
    expect(size.at(-1)?.done).toBe(3);
    expect(size.at(-1)?.bytes).toBe(777 + 400 + 400);
    expect(isNonDecreasing(size.map((p) => p.done))).toBe(true);
    expect(size.length).toBeGreaterThan(2);

    for (const p of out.progress) {
      expect(ScanProgressSchema.safeParse(p).success).toBe(true);
      expect(p.done ?? 0).toBeLessThanOrEqual(p.total ?? 0);
    }
  });

  it('leaves done and total out of the discover and docker phases', async () => {
    const fakes = multiRepoFakes();
    const out = collect();
    await runScanPipeline(REQUEST, out.hooks, new AbortController().signal, fakes.deps);
    const uncounted = [...eventsOf(out.progress, 'discover'), ...eventsOf(out.progress, 'docker')];
    expect(uncounted.length).toBeGreaterThanOrEqual(2);
    for (const p of uncounted) {
      expect(p).not.toHaveProperty('done');
      expect(p).not.toHaveProperty('total');
    }
  });

  it('still sends the last done/total of the git and size phases when every update is throttled', async () => {
    const fakes = makeFakes(); // a frozen clock: no in-phase update gets past the throttle
    const out = collect();
    await runScanPipeline(REQUEST, out.hooks, new AbortController().signal, fakes.deps);
    const pairs = (phase: ScanProgress['phase']): (number | undefined)[][] =>
      eventsOf(out.progress, phase).map((p) => [p.done, p.total]);
    expect(pairs('git')).toEqual([
      [0, 1],
      [1, 1],
    ]);
    expect(pairs('size')).toEqual([
      [0, 2],
      [2, 2],
    ]);
  });

  it('reports 0 of 0 when there is nothing to read or measure', async () => {
    const fakes = makeFakes({
      discoverRepos: async () => ({ repos: [], deniedPaths: [], aborted: false }),
    });
    const out = collect();
    const outcome = await runScanPipeline(
      REQUEST,
      out.hooks,
      new AbortController().signal,
      fakes.deps,
    );
    expect(outcome.result.final).toBe(true);
    expect(outcome.result.error).toBeUndefined();
    for (const phase of ['git', 'size'] as const) {
      const events = eventsOf(out.progress, phase);
      expect(events.length).toBeGreaterThan(0);
      for (const p of events) expect([p.done, p.total]).toEqual([0, 0]);
    }
  });
});
