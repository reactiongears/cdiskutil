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
    // Two walks of 2 s each at <= 10/s, plus the phase-entry event.
    expect(sizeEvents.length).toBeLessThanOrEqual(41);
    expect(sizeEvents.length).toBeGreaterThan(5);
  });
});
