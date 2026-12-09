// Worktree git state algorithm (spec 4.1).
//
// Decides whether a worktree holds unsaved work, so every read fails closed: a git read
// that errors, times out or prints something unexpected yields dirty=true, merged=false,
// unpushed='unknown' for that worktree.
//
// Squash detection (git 2.38+) has two strategies:
// - 'trivial-merge' (default, read-only): `merge-tree --trivial-merge <base> <default> HEAD`
//   prints nothing exactly when every path HEAD changed since the merge base already has
//   HEAD's content on the default branch. Writes no objects. It misses squash merges whose
//   files the default branch edited again afterwards (reported not merged: the safe side).
// - 'write-tree' (spec 4.1 as written): `merge-tree --write-tree` tree equals the default
//   tree, with GIT_OBJECT_DIRECTORY in a scratch dir and the repo's objects as alternate.
//   New objects land in the scratch dir, but git "freshens" (utime) objects that already
//   exist, including in the repo's object store, so loose object and pack mtimes in the
//   repo change. No config turns that off.
import { createHash } from 'node:crypto';
import { lstat, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import {
  FOR_EACH_REF_FORMAT,
  OID_RE,
  parseForEachRef,
  parseUpstreamTrack,
  resolveDefaultBranch,
  type DefaultBranch,
  type RefRecord,
} from '@lib/git/parse-refs';
import { parseStatusPorcelainV2 } from '@lib/git/parse-status';
import { parseWorktreeList, type WorktreeRecord } from '@lib/git/parse-worktree-list';
import type {
  FreshStatus,
  LastTouchedSource,
  OperationInProgress,
  WorktreeFlags,
} from '@shared/contracts';
import { runRead, type CommandResult, type RunReadOptions } from '../exec/run-command';
import { createScratchDir, removeScratchDir } from '../fs/scratch-dir';

const DAY_MS = 86_400_000;

export type RunReadFn = (
  tool: 'git',
  argv: readonly string[],
  opts: RunReadOptions,
) => Promise<CommandResult>;

export type SquashStrategy = 'trivial-merge' | 'write-tree';

export interface ReadWorktreeContext {
  /** Absolute path of the git binary (from ToolLocator). */
  gitPath: string;
  /** The staleDays setting. */
  staleDays: number;
  /** Epoch ms used for staleness; defaults to Date.now(). */
  now?: number;
  /**
   * `git --version` output or a bare version ("2.43.0"). Read once when omitted.
   * Squash detection runs only on git 2.38+.
   */
  gitVersion?: string | null;
  /** Squash detection strategy; defaults to 'trivial-merge' (read-only). */
  squashStrategy?: SquashStrategy;
  /**
   * 'write-tree' only: the scan's scratch dir (from createScratchDir) for merge-tree
   * objects. When omitted, one is created for this call and removed before it returns.
   */
  scratchDir?: string;
  /** Root under which external volumes mount; defaults to /Volumes. */
  volumesRoot?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Test seam; defaults to runRead. */
  runRead?: RunReadFn;
}

export interface WorktreeGitState {
  /** Path as git reports it. */
  path: string;
  /** realpath of the worktree, or `path` when it no longer exists. */
  realpath: string;
  /** Short branch name; null when detached. */
  branch: string | null;
  headSha: string;
  flags: WorktreeFlags;
  dirtyFileCount: number;
  operationInProgress: OperationInProgress | null;
  lastTouched: number;
  lastTouchedSource: LastTouchedSource;
  /** null when there is no upstream or it is gone. */
  ahead: number | null;
  behind: number | null;
  /** false when the path is under an unmounted /Volumes/<name>. */
  volumeMounted: boolean;
  lockReason: string | null;
  prunableReason: string | null;
  /** true when a read failed and the fail-closed values were used. */
  readFailed: boolean;
  fingerprint: string;
}

export interface RepoWorktreeState {
  /** Absolute git common dir. */
  commonDir: string;
  /** Default branch short name; null when undetectable (merged is then never set). */
  defaultBranch: string | null;
  /**
   * Whether the squash-equivalence check was available (git 2.38+, a default branch and,
   * for 'write-tree', a readable default tree and a scratch dir). When false, merged is
   * set only by ancestry.
   */
  squashCheck: boolean;
  /** Non-bare worktrees in `git worktree list` order; the first non-bare may be primary. */
  worktrees: WorktreeGitState[];
}

/** Thrown when the repo itself cannot be read (no worktree list to fail closed on). */
export class RepoReadError extends Error {
  constructor(message: string) {
    super(`git repo read failed: ${message}`);
    this.name = 'RepoReadError';
  }
}

// ---------------------------------------------------------------------------------------
// Pure helpers

export interface GitVersion {
  major: number;
  minor: number;
  patch: number;
}

/** Parses "git version 2.39.5 (Apple Git-154)" or "2.39.5"; null when not understood. */
export function parseGitVersion(text: string | null | undefined): GitVersion | null {
  if (typeof text !== 'string') return null;
  const m = /^(?:git version )?(\d+)\.(\d+)(?:\.(\d+))?/.exec(text.trim());
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3] ?? 0) };
}

/** merge-tree --write-tree needs git 2.38+. Unknown versions never run it. */
export function supportsSquashCheck(version: GitVersion | null): boolean {
  if (version === null) return false;
  return version.major > 2 || (version.major === 2 && version.minor >= 38);
}

/**
 * Flags that identify a worktree's state. `stale` is left out on purpose: it depends on the
 * clock (`now - lastTouched`), so a plan built from a cached scan would otherwise turn
 * skipped_changed just because the stale threshold passed. Staleness is still re-evaluated
 * at execute time; it never changes the argv.
 */
const FINGERPRINT_FLAG_KEYS: readonly Exclude<keyof WorktreeFlags, 'stale'>[] = [
  'primary',
  'merged',
  'dirty',
  'unpushed',
  'detached',
  'locked',
  'prunable',
  'missing',
];

/** Identity of a worktree's safety-relevant state; any change means "re-check". Clock-free. */
export function worktreeFingerprint(
  realpathValue: string,
  headSha: string,
  flags: WorktreeFlags,
  dirtyFileCount: number,
  operationInProgress: OperationInProgress | null,
): string {
  const canonical = JSON.stringify([
    realpathValue,
    headSha,
    FINGERPRINT_FLAG_KEYS.map((k) => flags[k]),
    dirtyFileCount,
    operationInProgress,
  ]);
  return `wt2:${createHash('sha256').update(canonical).digest('hex')}`;
}

/** The evaluateSafety input for a worktree state. */
export function toFreshStatus(state: WorktreeGitState): Extract<FreshStatus, { kind: 'worktree' }> {
  return {
    kind: 'worktree',
    ...state.flags,
    operationInProgress: state.operationInProgress !== null,
    volumeMounted: state.volumeMounted,
  };
}

// ---------------------------------------------------------------------------------------
// fs helpers

function isNotFound(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/** true when the path is gone; false when it exists or cannot be checked (e.g. EACCES). */
async function isMissing(p: string): Promise<boolean> {
  try {
    await lstat(p);
    return false;
  } catch (err) {
    return isNotFound(err);
  }
}

/**
 * false when `p` is under `<volumesRoot>/<name>` and that volume is not mounted (the
 * mount point is gone, or sits on the same device as volumesRoot). Paths outside
 * volumesRoot are on the boot volume. Any error checking a volume yields false.
 */
export async function isVolumeMounted(p: string, volumesRoot = '/Volumes'): Promise<boolean> {
  const rel = path.relative(volumesRoot, path.resolve(p));
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return true;
  const name = rel.split(path.sep)[0] as string;
  const mountPoint = path.join(volumesRoot, name);
  try {
    const realMount = await realpath(mountPoint);
    const realRoot = await realpath(volumesRoot);
    // e.g. "/Volumes/Macintosh HD" -> "/": a link to a mounted path elsewhere.
    if (path.dirname(realMount) !== realRoot) return true;
    const [mountStat, rootStat] = await Promise.all([stat(realMount), stat(realRoot)]);
    return mountStat.isDirectory() && mountStat.dev !== rootStat.dev;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------------------
// git reads

class Reader {
  constructor(private readonly ctx: ReadWorktreeContext) {}

  /**
   * Runs a git read. Returns null on a rejected argv, spawn error, timeout or kill.
   * Non-zero exits are returned for the caller to judge. Aborts propagate.
   */
  async run(argv: readonly string[], env?: Record<string, string>): Promise<CommandResult | null> {
    const fn = this.ctx.runRead ?? runRead;
    try {
      const res = await fn('git', argv, {
        binaryPath: this.ctx.gitPath,
        ...(this.ctx.timeoutMs !== undefined ? { timeoutMs: this.ctx.timeoutMs } : {}),
        ...(this.ctx.signal ? { signal: this.ctx.signal } : {}),
        ...(env ? { env } : {}),
      });
      if (res.timedOut || res.exitCode === null) return null;
      return res;
    } catch (err) {
      if (this.ctx.signal?.aborted) throw err;
      return null;
    }
  }

  /** Runs a read that must exit 0; returns stdout or null. */
  async ok(argv: readonly string[]): Promise<string | null> {
    const res = await this.run(argv);
    return res !== null && res.exitCode === 0 ? res.stdout : null;
  }
}

/** Fail-closed marker for a per-worktree read. */
class ReadFailed extends Error {}

function need<T>(value: T | null): T {
  if (value === null) throw new ReadFailed();
  return value;
}

const OPERATION_PATHS: readonly [string, OperationInProgress][] = [
  ['rebase-merge', 'rebase'],
  ['rebase-apply', 'rebase'],
  ['MERGE_HEAD', 'merge'],
  ['CHERRY_PICK_HEAD', 'cherry_pick'],
  ['REVERT_HEAD', 'revert'],
  ['BISECT_LOG', 'bisect'],
];

interface RepoContext {
  repoDir: string;
  objectsDir: string;
  refs: RefRecord[] | null;
  hasRemotes: boolean;
  defaultBranch: DefaultBranch | null;
  /** Squash strategy in effect; null when the squash check is off. */
  squash: SquashStrategy | null;
  /** 'write-tree' only. */
  defaultTree: string | null;
  scratchDir: string | null;
  /** A repo-level read failed: every worktree fails closed. */
  failed: boolean;
}

interface WorktreeReads {
  dirtyFileCount: number;
  operationInProgress: OperationInProgress | null;
  merged: boolean;
  unpushed: number | 'unknown';
  headDateMs: number;
  indexMtimeMs: number | null;
}

/** Returns the operation in progress and the index mtime, via the worktree's own admin dir. */
async function readAdminDir(
  reader: Reader,
  wtPath: string,
): Promise<{ op: OperationInProgress | null; indexMtimeMs: number | null }> {
  const names = [...OPERATION_PATHS.map(([n]) => n), 'index'];
  const argv = ['-C', wtPath, 'rev-parse', '--path-format=absolute'];
  for (const n of names) argv.push('--git-path', n);
  const out = need(await reader.ok(argv));
  const lines = out.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  // A newline inside a path would shift the lines: fail closed.
  if (lines.length !== names.length || lines.some((l) => !path.isAbsolute(l))) {
    throw new ReadFailed();
  }
  let op: OperationInProgress | null = null;
  for (let i = 0; i < OPERATION_PATHS.length; i++) {
    try {
      await lstat(lines[i] as string);
      op ??= (OPERATION_PATHS[i] as [string, OperationInProgress])[1];
    } catch (err) {
      if (!isNotFound(err)) throw new ReadFailed();
    }
  }
  let indexMtimeMs: number | null;
  try {
    indexMtimeMs = (await lstat(lines[names.length - 1] as string)).mtimeMs;
  } catch {
    // No index yet (or unreadable): lastTouched falls back to the HEAD commit date.
    indexMtimeMs = null;
  }
  return { op, indexMtimeMs };
}

/**
 * Read-only squash check: true when every path HEAD changed since its merge base with the
 * default branch has exactly HEAD's content (and mode) on the default branch.
 */
async function readContained(
  reader: Reader,
  repo: RepoContext,
  def: DefaultBranch,
  head: string,
): Promise<boolean> {
  const mb = need(await reader.run(['-C', repo.repoDir, 'merge-base', def.oid, head]));
  if (mb.exitCode === 1) return false; // unrelated histories
  if (mb.exitCode !== 0) throw new ReadFailed();
  const base = mb.stdout.trim();
  if (!OID_RE.test(base)) throw new ReadFailed();
  const mt = need(
    await reader.run(['-C', repo.repoDir, 'merge-tree', '--trivial-merge', base, def.oid, head]),
  );
  if (mt.exitCode !== 0) throw new ReadFailed();
  return mt.stdout === '';
}

async function readMerged(reader: Reader, repo: RepoContext, head: string): Promise<boolean> {
  const def = repo.defaultBranch;
  if (def === null) return false;
  const anc = need(
    await reader.run(['-C', repo.repoDir, 'merge-base', '--is-ancestor', head, def.oid]),
  );
  if (anc.exitCode === 0) return true;
  if (anc.exitCode !== 1) throw new ReadFailed();

  if (repo.squash === 'trivial-merge') return readContained(reader, repo, def, head);
  if (repo.squash !== 'write-tree' || repo.defaultTree === null || repo.scratchDir === null) {
    return false;
  }

  // Squash-equivalent: merging HEAD into the default branch would change nothing.
  const mt = need(
    await reader.run(['-C', repo.repoDir, 'merge-tree', '--write-tree', def.oid, head], {
      GIT_OBJECT_DIRECTORY: repo.scratchDir,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: repo.objectsDir,
    }),
  );
  if (mt.exitCode === 1) return false; // conflicts
  if (mt.exitCode !== 0) throw new ReadFailed();
  const firstLine = mt.stdout.split('\n')[0] ?? '';
  if (!OID_RE.test(firstLine)) throw new ReadFailed();
  return firstLine === repo.defaultTree;
}

async function readUnpushed(
  reader: Reader,
  repo: RepoContext,
  head: string,
): Promise<number | 'unknown'> {
  if (!repo.hasRemotes) return 'unknown';
  const out = need(
    await reader.ok(['-C', repo.repoDir, 'rev-list', '--count', head, '--not', '--remotes']),
  );
  const text = out.trim();
  if (!/^\d+$/.test(text)) throw new ReadFailed();
  return Number(text);
}

async function readHeadDate(reader: Reader, repo: RepoContext, head: string): Promise<number> {
  const out = need(await reader.ok(['-C', repo.repoDir, 'log', '-1', '--format=%ct', head]));
  const text = out.trim();
  if (!/^\d+$/.test(text)) throw new ReadFailed();
  return Number(text) * 1000;
}

async function readStatus(reader: Reader, wtPath: string): Promise<number> {
  // --untracked-files is pinned: status.showUntrackedFiles=no in the user's config would
  // otherwise hide untracked work and report a dirty worktree as clean.
  const out = need(
    await reader.ok(['-C', wtPath, 'status', '--porcelain=v2', '-z', '--untracked-files=normal']),
  );
  try {
    return parseStatusPorcelainV2(out).total;
  } catch {
    throw new ReadFailed();
  }
}

async function readWorktree(
  reader: Reader,
  repo: RepoContext,
  rec: WorktreeRecord,
): Promise<WorktreeReads> {
  const head = rec.head;
  if (head === null || !OID_RE.test(head) || /^0+$/.test(head)) throw new ReadFailed();
  const [dirtyFileCount, admin, merged, unpushed, headDateMs] = await Promise.all([
    readStatus(reader, rec.path),
    readAdminDir(reader, rec.path),
    readMerged(reader, repo, head),
    readUnpushed(reader, repo, head),
    readHeadDate(reader, repo, head),
  ]);
  return {
    dirtyFileCount,
    operationInProgress: admin.op,
    merged,
    unpushed,
    headDateMs,
    indexMtimeMs: admin.indexMtimeMs,
  };
}

async function settle<T>(p: Promise<T>, signal?: AbortSignal): Promise<T | null> {
  try {
    return await p;
  } catch (err) {
    if (err instanceof ReadFailed) return null;
    if (signal?.aborted) throw err;
    // Unexpected errors (fs, parse) fail closed too.
    return null;
  }
}

async function lastTouchedFor(
  reads: WorktreeReads | null,
  wtPath: string,
): Promise<{ lastTouched: number; source: LastTouchedSource }> {
  if (reads !== null) {
    const idx = reads.indexMtimeMs;
    if (idx !== null && idx > reads.headDateMs) {
      return { lastTouched: Math.floor(idx), source: 'index_mtime' };
    }
    return { lastTouched: Math.floor(reads.headDateMs), source: 'head_commit' };
  }
  try {
    return { lastTouched: Math.floor((await lstat(wtPath)).mtimeMs), source: 'mtime' };
  } catch {
    return { lastTouched: 0, source: 'mtime' };
  }
}

function shortBranch(ref: string | null): string | null {
  if (ref === null) return null;
  return ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref;
}

async function buildState(
  reader: Reader,
  repo: RepoContext,
  rec: WorktreeRecord,
  primary: boolean,
  ctx: ReadWorktreeContext,
): Promise<WorktreeGitState> {
  const missing = await isMissing(rec.path);
  const skipReads = repo.failed || missing || rec.prunable;
  const reads = skipReads ? null : await settle(readWorktree(reader, repo, rec), ctx.signal);
  const failed = reads === null;

  const { lastTouched, source } = await lastTouchedFor(reads, rec.path);
  const merged = failed ? false : reads.merged;
  const now = ctx.now ?? Date.now();
  const flags: WorktreeFlags = {
    primary,
    merged,
    dirty: failed ? true : reads.dirtyFileCount > 0 || reads.operationInProgress !== null,
    unpushed: failed ? 'unknown' : reads.unpushed,
    detached: rec.detached,
    locked: rec.locked,
    prunable: rec.prunable,
    missing,
    stale: !merged && now - lastTouched >= ctx.staleDays * DAY_MS,
  };
  const dirtyFileCount = failed ? 0 : reads.dirtyFileCount;
  const operationInProgress = failed ? null : reads.operationInProgress;

  let real = rec.path;
  if (!missing) {
    try {
      real = await realpath(rec.path);
    } catch {
      real = rec.path;
    }
  }

  let ahead: number | null = null;
  let behind: number | null = null;
  if (rec.branch !== null && repo.refs !== null) {
    const ref = repo.refs.find((r) => r.refname === rec.branch);
    const ab = ref ? parseUpstreamTrack(ref.upstream, ref.track) : null;
    if (ab) ({ ahead, behind } = ab);
  }

  const headSha = rec.head ?? '';
  return {
    path: rec.path,
    realpath: real,
    branch: shortBranch(rec.branch),
    headSha,
    flags,
    dirtyFileCount,
    operationInProgress,
    lastTouched,
    lastTouchedSource: source,
    ahead,
    behind,
    volumeMounted: await isVolumeMounted(real, ctx.volumesRoot),
    lockReason: rec.lockReason,
    prunableReason: rec.prunableReason,
    readFailed: failed,
    fingerprint: worktreeFingerprint(real, headSha, flags, dirtyFileCount, operationInProgress),
  };
}

/**
 * Reads every worktree of the repo containing `repoDir` (an existing worktree or git
 * dir). Throws RepoReadError when the repo or its worktree list cannot be read.
 */
export async function readRepoWorktrees(
  repoDir: string,
  ctx: ReadWorktreeContext,
): Promise<RepoWorktreeState> {
  const reader = new Reader(ctx);

  const dirs = await reader.ok([
    '-C',
    repoDir,
    'rev-parse',
    '--path-format=absolute',
    '--git-common-dir',
    '--git-path',
    'objects',
  ]);
  const dirLines = dirs?.split('\n').filter((l) => l !== '') ?? [];
  if (dirLines.length !== 2 || !dirLines.every((l) => path.isAbsolute(l))) {
    throw new RepoReadError('could not resolve the git common dir');
  }
  const [commonDir, objectsDir] = dirLines as [string, string];

  const listOut = await reader.ok(['-C', repoDir, 'worktree', 'list', '--porcelain', '-z']);
  if (listOut === null) throw new RepoReadError('git worktree list failed');
  let records: WorktreeRecord[];
  try {
    records = parseWorktreeList(listOut);
  } catch (err) {
    throw new RepoReadError((err as Error).message);
  }

  const repo: RepoContext = {
    repoDir,
    objectsDir,
    refs: null,
    hasRemotes: false,
    defaultBranch: null,
    squash: null,
    defaultTree: null,
    scratchDir: null,
    failed: false,
  };

  const refsOut = await reader.ok([
    '-C',
    repoDir,
    'for-each-ref',
    FOR_EACH_REF_FORMAT,
    'refs/heads',
    'refs/remotes',
  ]);
  try {
    if (refsOut === null) throw new Error('for-each-ref failed');
    repo.refs = parseForEachRef(refsOut);
    repo.hasRemotes = repo.refs.some((r) => r.refname.startsWith('refs/remotes/'));
    repo.defaultBranch = resolveDefaultBranch(repo.refs);
  } catch {
    repo.failed = true;
  }

  const version = ctx.gitVersion !== undefined ? ctx.gitVersion : await reader.ok(['--version']);
  const strategy = ctx.squashStrategy ?? 'trivial-merge';
  if (
    !repo.failed &&
    repo.defaultBranch !== null &&
    supportsSquashCheck(parseGitVersion(version))
  ) {
    repo.squash = strategy;
  }

  let ownScratch: string | null = null;
  try {
    if (repo.squash === 'write-tree' && repo.defaultBranch !== null) {
      const tree = await reader.ok([
        '-C',
        repoDir,
        'rev-parse',
        '--verify',
        '--quiet',
        `${repo.defaultBranch.oid}^{tree}`,
      ]);
      const treeOid = tree?.trim() ?? '';
      if (OID_RE.test(treeOid)) repo.defaultTree = treeOid;
      else repo.failed = true;

      if (!repo.failed) {
        if (ctx.scratchDir !== undefined) {
          repo.scratchDir = ctx.scratchDir;
        } else {
          try {
            ownScratch = await createScratchDir();
            repo.scratchDir = ownScratch;
          } catch {
            // Without a scratch dir merge-tree would write into the repo: skip the squash
            // check (merged then only via ancestry, the conservative direction).
            repo.squash = null;
          }
        }
      }
    }

    const worktrees = await Promise.all(
      records.flatMap((rec, i) => (rec.bare ? [] : [buildState(reader, repo, rec, i === 0, ctx)])),
    );
    return {
      commonDir,
      defaultBranch: repo.defaultBranch?.name ?? null,
      squashCheck: !repo.failed && repo.squash !== null,
      worktrees,
    };
  } finally {
    // A leftover dir is reclaimed by sweepScratchDirs at startup.
    if (ownScratch !== null) await removeScratchDir(ownScratch).catch(() => undefined);
  }
}
