// Scanner pipeline (spec 4): discovery, git state, size walk, docker, in that order. Read-only.
//
// Emits a progress event per phase change (at most five per scan) and throttles the in-phase
// byte/path/done updates to 10 per second, plus partial snapshots (final: false) after the git
// phase and as sizes arrive (at most one per second). The git and size phases count their units
// (repos read, worktrees measured) in `done` of `total`, and each ends with one unthrottled event
// so the last count always goes out. Cancellation is an AbortSignal: it is checked
// between phases and between worktrees and passed to every reader, and a cancelled scan never
// starts the docker phase. A reader failure ends the scan with phase 'failed' and an error code.
// Each scan owns one scratch dir (for merge-tree objects) that is removed in `finally`.
import path from 'node:path';
import { evaluateSafety } from '@lib/safety/evaluate-safety';
import {
  makeWorktreeId,
  type AppError,
  type DockerInfo,
  type DockerItem,
  type ErrorCode,
  type ScanProgress,
  type ScanRequest,
  type ScanResult,
  type ScanSkipEntry,
  type WorktreeItem,
} from '@shared/contracts';
import {
  readDocker,
  type DockerReadOptions,
  type DockerReadResult,
} from '@node/docker/read-docker';
import { listWorkspacePackageRoots } from '@node/fs/build-dir-candidates';
import { createScratchDir, removeScratchDir } from '@node/fs/scratch-dir';
import { sizeWalk, type SizeWalkOptions, type SizeWalkResult } from '@node/fs/size-walk';
import {
  discoverRepos,
  type DiscoverReposOptions,
  type DiscoverReposResult,
} from '@node/git/discover-repos';
import {
  readRepoWorktrees,
  RepoReadError,
  toFreshStatus,
  type ReadWorktreeContext,
  type RepoWorktreeState,
  type WorktreeGitState,
} from '@node/git/read-worktree-state';
import { RpcError } from '@node/rpc/port-rpc';

export const PROGRESS_MIN_INTERVAL_MS = 100;
export const PARTIAL_MIN_INTERVAL_MS = 1000;

/** The readers and clock the pipeline uses; tests replace them with fakes. */
export interface PipelineDeps {
  discoverRepos(opts: DiscoverReposOptions): Promise<DiscoverReposResult>;
  readRepoWorktrees(repoDir: string, ctx: ReadWorktreeContext): Promise<RepoWorktreeState>;
  sizeWalk(root: string, opts: SizeWalkOptions): Promise<SizeWalkResult>;
  listWorkspacePackageRoots(root: string): Promise<string[]>;
  readDocker(opts: DockerReadOptions): Promise<DockerReadResult>;
  createScratchDir(): Promise<string>;
  removeScratchDir(dir: string): Promise<void>;
  now(): number;
}

export const defaultPipelineDeps: PipelineDeps = {
  discoverRepos,
  readRepoWorktrees,
  sizeWalk,
  listWorkspacePackageRoots,
  readDocker,
  createScratchDir,
  removeScratchDir,
  now: () => Date.now(),
};

export interface PipelineHooks {
  onProgress(progress: ScanProgress): void;
  /** A snapshot with final: false. */
  onPartial(result: ScanResult): void;
}

export interface PipelineOutcome {
  /** True when the signal aborted the scan; `result` is then a non-final snapshot. */
  cancelled: boolean;
  result: ScanResult;
}

const NO_DOCKER: DockerInfo = {
  state: 'not_installed',
  contextName: null,
  daemonId: null,
  vmDiskBytes: null,
};

function isAbortError(err: unknown): boolean {
  return (err as { name?: unknown } | null)?.name === 'AbortError';
}

function toAppError(err: unknown): AppError {
  if (err instanceof RpcError) return err.toAppError();
  const code: ErrorCode = 'INTERNAL';
  const message = err instanceof Error ? err.message : String(err);
  return { code, message: message.slice(0, 500) };
}

/** Display name of a repo: the folder that holds `.git`, or the bare repo's own folder. */
function repoName(commonDir: string): string {
  const base = path.basename(commonDir);
  const name = base === '.git' ? path.basename(path.dirname(commonDir)) : base;
  return name.slice(0, 1024);
}

function isUnder(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

class Cancelled extends Error {
  constructor() {
    super('scan cancelled');
    this.name = 'Cancelled';
  }
}

export async function runScanPipeline(
  request: ScanRequest,
  hooks: PipelineHooks,
  signal: AbortSignal,
  deps: PipelineDeps = defaultPipelineDeps,
): Promise<PipelineOutcome> {
  const items = new Map<string, WorktreeItem>();
  const states = new Map<string, WorktreeGitState>();
  const denied = new Set<string>();
  let dockerInfo: DockerInfo = NO_DOCKER;
  let dockerItems: DockerItem[] = [];

  const counters = { repos: 0, worktrees: 0, bytes: 0, currentPath: null as string | null };
  let phase: Exclude<ScanProgress['phase'], 'failed'> = 'discover';
  /** What the current phase has finished of what it must do; null where it has no unit count. */
  let units: { done: number; total: number } | null = null;
  let lastProgressAt = -Infinity;
  let lastPartialAt = -Infinity;

  const progress = (p: ScanProgress): void => {
    try {
      hooks.onProgress(p);
    } catch {
      // A broken listener must not abort the scan.
    }
  };
  const send = (now: number): void => {
    lastProgressAt = now;
    progress({ phase, ...counters, ...(units === null ? {} : units) });
  };
  const enter = (next: typeof phase, total?: number): void => {
    phase = next;
    units = total === undefined ? null : { done: 0, total };
    send(deps.now());
  };
  const tick = (): void => {
    const now = deps.now();
    if (now - lastProgressAt < PROGRESS_MIN_INTERVAL_MS) return;
    send(now);
  };
  /** Sends the current state now, ahead of the throttle (the last event of a phase). */
  const flush = (): void => {
    send(deps.now());
  };
  /** One repo read or one worktree measured. */
  const finishUnit = (): void => {
    if (units !== null) units.done += 1;
    tick();
  };

  const snapshot = (final: boolean, error?: AppError): ScanResult => ({
    final,
    ...(error ? { error } : {}),
    scannedAt: deps.now(),
    worktrees: [...items.values()].map((item) => ({ ...item })),
    dockerItems,
    docker: dockerInfo,
    deniedPaths: [...denied].sort(),
  });
  const partial = (force: boolean): void => {
    const now = deps.now();
    if (!force && now - lastPartialAt < PARTIAL_MIN_INTERVAL_MS) return;
    lastPartialAt = now;
    try {
      hooks.onPartial(snapshot(false));
    } catch {
      // See above.
    }
  };
  const checkCancelled = (): void => {
    if (signal.aborted) throw new Cancelled();
  };

  let scratchDir: string | null = null;
  try {
    scratchDir = await deps.createScratchDir();

    // ---- discover
    enter('discover');
    checkCancelled();
    if (request.gitPath === null) throw new RpcError('TOOL_MISSING', 'git was not found');
    const gitPath = request.gitPath;
    const discovered = await deps.discoverRepos({
      gitPath,
      devRoots: request.devRoots,
      addedPaths: request.addedPaths,
      signal,
    });
    for (const p of discovered.deniedPaths) denied.add(p);
    checkCancelled();
    if (discovered.aborted) throw new Cancelled();
    counters.repos = discovered.repos.length;

    // ---- git
    enter('git', discovered.repos.length);
    for (const repo of discovered.repos) {
      checkCancelled();
      const repoDir = repo.paths[0] ?? repo.commonDir;
      counters.currentPath = repoDir;
      let state: RepoWorktreeState;
      try {
        state = await deps.readRepoWorktrees(repoDir, {
          gitPath,
          staleDays: request.staleDays,
          scratchDir,
          signal,
        });
      } catch (err) {
        if (signal.aborted || isAbortError(err)) throw new Cancelled();
        if (err instanceof RepoReadError) {
          denied.add(repoDir); // a repo that cannot be read is reported, not fatal
          finishUnit();
          continue;
        }
        throw err;
      }
      for (const wt of state.worktrees) {
        let itemId: string;
        try {
          itemId = makeWorktreeId(wt.realpath);
        } catch {
          denied.add(wt.path);
          continue;
        }
        if (items.has(itemId)) continue;
        const base: Omit<WorktreeItem, 'safety'> = {
          itemId,
          path: wt.path,
          repo: repoName(state.commonDir),
          branch: wt.branch,
          headSha: wt.headSha,
          flags: wt.flags,
          dirtyFileCount: wt.dirtyFileCount,
          operationInProgress: wt.operationInProgress,
          lastTouched: wt.lastTouched,
          lastTouchedSource: wt.lastTouchedSource,
          sizeBytes: null,
          breakdown: [],
          buildDirs: [],
          ahead: wt.ahead,
          behind: wt.behind,
        };
        items.set(itemId, { ...base, safety: evaluateSafety(base, toFreshStatus(wt)) });
        states.set(itemId, wt);
        counters.worktrees = items.size;
      }
      finishUnit();
    }
    counters.currentPath = null;
    flush();
    partial(true);

    // ---- size
    const measurable = (wt: WorktreeGitState): boolean => !wt.flags.missing && wt.volumeMounted;
    enter('size', [...states.values()].filter(measurable).length);
    const skipById = new Map<string, ScanSkipEntry>((request.skip ?? []).map((s) => [s.itemId, s]));
    const allRoots = [...states.values()].map((s) => s.realpath);
    let doneBytes = 0;
    for (const [itemId, item] of items) {
      checkCancelled();
      const wt = states.get(itemId) as WorktreeGitState;
      if (!measurable(wt)) continue; // nothing on disk to measure

      const cached = skipById.get(itemId);
      if (cached && cached.fingerprint === wt.fingerprint) {
        item.sizeBytes = cached.sizeBytes;
        item.breakdown = cached.breakdown;
        item.buildDirs = cached.buildDirs;
        doneBytes += cached.sizeBytes;
        counters.bytes = doneBytes;
        finishUnit();
        continue;
      }

      const nested = allRoots.filter((other) => isUnder(other, wt.realpath));
      let packageRoots: string[] = [];
      try {
        packageRoots = await deps.listWorkspacePackageRoots(wt.realpath);
      } catch {
        // Unreadable workspaces field: only the root is searched for build dirs.
      }
      const walk = await deps.sizeWalk(wt.realpath, {
        signal,
        excludeRoots: nested,
        buildDirRoots: ['', ...packageRoots],
        onProgress: (bytes, currentPath) => {
          counters.bytes = doneBytes + bytes;
          counters.currentPath = currentPath;
          tick();
        },
      });
      for (const p of walk.deniedPaths) denied.add(p);
      checkCancelled();
      doneBytes += walk.totalBytes;
      counters.bytes = doneBytes;
      counters.currentPath = null;
      if (!walk.partial) {
        item.sizeBytes = walk.totalBytes;
        item.breakdown = walk.breakdown;
        item.buildDirs = walk.buildDirs;
      }
      finishUnit();
      partial(false);
    }
    flush();

    // ---- docker
    checkCancelled();
    enter('docker');
    const docker = await deps.readDocker({ binaryPath: request.dockerPath, signal });
    checkCancelled();
    dockerInfo = docker.info;
    dockerItems = docker.items;

    return { cancelled: false, result: snapshot(true) };
  } catch (err) {
    if (err instanceof Cancelled || signal.aborted || isAbortError(err)) {
      return { cancelled: true, result: snapshot(false) };
    }
    const error = toAppError(err);
    progress({ phase: 'failed', error: error.code, ...counters });
    return { cancelled: false, result: snapshot(true, error) };
  } finally {
    if (scratchDir !== null) {
      try {
        await deps.removeScratchDir(scratchDir);
      } catch {
        // The startup sweep removes anything left behind.
      }
    }
  }
}
