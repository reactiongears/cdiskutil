// Build-dir clearing (spec 5.2): the only recursive delete over user worktree contents.
// One of the two modules allowed to call fs.rm (the other is src/node/fs/scratch-dir.ts).
//
// Order of guards:
//   1. assertPermit, before any fs or git access.
//   2. The worktree root: a clean absolute path, not a symlink, not '/', not $HOME (nor an
//      ancestor of it), the toplevel of its checkout, and not the primary checkout.
//   3. Targets: the intersection of the confirmed deletePaths with fresh candidates
//      (listBuildDirCandidates for real dirs; an allowlisted location for symlinks).
//   4. Initial check of every target: fs checks, git checks, fs checks again.
//   5. For each target: permit still live; for a directory, a bounded lstat walk of the whole
//      tree that refuses it if any directory below it is on another device (a nested mount:
//      fs.rm would descend into it and delete data that is not part of the worktree).
//   6. Immediately before removal: root re-checked and unchanged, location still allowlisted,
//      the full target check again, and the target's identity (kind, dev, ino) equal to the one
//      seen in step 4. Then fs.rm (a directory) or fs.unlink (a symlink: the link only, never
//      its target).
// Every failure is fail-closed: an error during a check skips the target.
import type { Dir, Stats } from 'node:fs';
import { lstat, opendir, realpath, rm, statfs, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { BUILD_DIR_NAMES } from '@shared/contracts/policy';
import { isCleanAbsolutePath } from '@node/exec/command-policy';
import {
  listBuildDirCandidates,
  listWorkspacePackageRoots,
  type GitReadFn,
} from '@node/fs/build-dir-candidates';
import { fsLimiter } from '@node/fs/fs-limiter';
import { assertPermit, type ExecutionPermit } from './execution-permit';

export type RootRefusalReason =
  | 'invalid_path'
  | 'root_missing'
  | 'root_symlink'
  | 'not_directory'
  | 'filesystem_root'
  | 'home'
  | 'not_worktree_root'
  | 'primary'
  | 'git_failed'
  | 'check_failed';

export type BuildDirSkipReason =
  | 'invalid_path'
  | 'not_candidate'
  | 'tracked'
  | 'untracked'
  | 'git_failed'
  | 'outside_root'
  | 'other_device'
  /** A directory below the target is on another device (a mount inside the build dir). */
  | 'nested_mount'
  /** The nested-mount walk hit its entry cap or time budget; refused rather than unverified. */
  | 'walk_limit'
  | 'nested_worktree'
  | 'not_directory'
  | 'changed'
  | 'root_changed'
  | 'check_failed'
  | 'cancelled';

export type BuildDirStatus =
  | 'removed'
  | 'already_gone'
  | 'skipped_blocked'
  | 'skipped_changed'
  | 'skipped_cancelled'
  | 'failed';

export interface BuildDirResult {
  /** The confirmed absolute path, as given. */
  path: string;
  /** Root-relative posix path, when the confirmed path mapped to one. */
  relPath?: string;
  /** What was found at the initial check. */
  kind?: 'dir' | 'symlink';
  status: BuildDirStatus;
  reason?: BuildDirSkipReason;
  /** errno code (or message) when status is `failed`. */
  error?: string;
  /** statfs delta around this one removal; absent when statfs failed. */
  measuredFreedBytes?: number;
}

export interface ClearBuildDirsResult {
  /** Set when the worktree root was refused; nothing was touched. */
  refused?: RootRefusalReason;
  results: BuildDirResult[];
  /** statfs delta across the whole run; absent when refused or statfs failed. */
  measuredFreedBytes?: number;
}

export interface ClearBuildDirsOptions {
  /** git read runner (the caller binds the binary); argv starts with `-C <root>`. */
  runRead: GitReadFn;
  /** Defaults to os.homedir(). */
  homeDir?: string;
  /**
   * Called before each target's final re-check, after every initial check has run.
   * A test seam for check-to-use races; it cannot change any decision except by changing the
   * filesystem, which any other process could do too.
   */
  beforeRecheck?: (absPath: string) => void | Promise<void>;
  /** Entry cap for each nested-mount walk (default MAX_WALK_ENTRIES). Exceeding it refuses. */
  walkEntryCap?: number;
  /** Time budget in ms for each nested-mount walk (default WALK_TIME_BUDGET_MS). */
  walkTimeBudgetMs?: number;
}

type TargetKind = 'dir' | 'symlink';

interface Identity {
  kind: TargetKind;
  dev: number;
  ino: number;
}

interface RootContext {
  realRoot: string;
  dev: number;
  ino: number;
  /** Realpaths of every other worktree of this repository (primary included). */
  otherWorktrees: string[];
}

type RootCheck = { ok: true; ctx: RootContext } | { ok: false; reason: RootRefusalReason };

type TargetCheck =
  | { ok: true; ident: Identity }
  | { ok: false; gone: true }
  | { ok: false; gone: false; reason: BuildDirSkipReason };

const BUILD_DIR_NAME_SET: ReadonlySet<string> = new Set(BUILD_DIR_NAMES);
const MAX_CONFIRMED_PATHS = 200;
/** Same refusals as the candidate lister, so a confirmed path can never carry pathspec magic. */
const UNSAFE_SEGMENT_RE = /[*?[\]{}()!\\:\0\n\r]/;
/** Directory entries one nested-mount walk may visit before it refuses the dir. */
const MAX_WALK_ENTRIES = 2_000_000;
/** Wall-clock budget for one nested-mount walk before it refuses the dir. */
const WALK_TIME_BUDGET_MS = 120_000;
/** Directories scanned per round of the walk (each scan holds one fsLimiter slot). */
const WALK_BATCH = 64;

function errCode(err: unknown): string | undefined {
  if (typeof err !== 'object' || err === null || !('code' in err)) return undefined;
  const code = (err as { code: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

function isNotFound(err: unknown): boolean {
  const code = errCode(err);
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/** `child` is strictly inside `parent` (both absolute, clean). */
function isInside(child: string, parent: string): boolean {
  const prefix = parent === path.sep ? parent : parent + path.sep;
  return child !== parent && child.startsWith(prefix);
}

function isInsideOrEqual(child: string, parent: string): boolean {
  return child === parent || isInside(child, parent);
}

async function lstatOrNull(p: string): Promise<Stats | null> {
  try {
    return await lstat(p);
  } catch (err) {
    if (isNotFound(err)) return null;
    throw err;
  }
}

async function realpathOrResolved(p: string): Promise<string> {
  try {
    return await realpath(p);
  } catch {
    return path.resolve(p);
  }
}

async function freeBytes(p: string): Promise<number | null> {
  try {
    const s = await statfs(p);
    return Number(s.bavail) * Number(s.bsize);
  } catch {
    return null;
  }
}

function freedBetween(before: number | null, after: number | null): number | undefined {
  if (before === null || after === null) return undefined;
  return Math.max(0, after - before);
}

/** Root-relative posix path for an allowlisted build-dir location, or null. */
function toRelPath(confirmed: unknown, bases: readonly string[]): string | null {
  if (typeof confirmed !== 'string' || !isCleanAbsolutePath(confirmed)) return null;
  for (const base of bases) {
    if (!isInside(confirmed, base)) continue;
    const rel = path.relative(base, confirmed).split(path.sep).join('/');
    const segments = rel.split('/');
    const name = segments[segments.length - 1];
    if (name === undefined || !BUILD_DIR_NAME_SET.has(name)) return null;
    const ok = segments.every(
      (seg) =>
        seg.length > 0 &&
        seg !== '.' &&
        seg !== '..' &&
        seg !== '.git' &&
        !UNSAFE_SEGMENT_RE.test(seg),
    );
    return ok ? rel : null;
  }
  return null;
}

/** Package root of a candidate rel path ('' for the worktree root). */
function packageRootOf(rel: string): string {
  const dir = path.posix.dirname(rel);
  return dir === '.' ? '' : dir;
}

async function isAllowlistedLocation(realRoot: string, rel: string): Promise<boolean> {
  const pkg = packageRootOf(rel);
  if (pkg === '') return true;
  return (await listWorkspacePackageRoots(realRoot)).includes(pkg);
}

function parseWorktreeList(stdout: string): string[] {
  const out: string[] = [];
  for (const field of stdout.split('\0')) {
    if (field.startsWith('worktree ')) out.push(field.slice('worktree '.length));
  }
  return out;
}

// ---------------------------------------------------------------------------------------
// Root

async function checkRoot(
  worktree: string,
  homeDir: string,
  runRead: GitReadFn,
): Promise<RootCheck> {
  if (!isCleanAbsolutePath(worktree)) return { ok: false, reason: 'invalid_path' };
  if (worktree === path.sep) return { ok: false, reason: 'filesystem_root' };

  const st = await lstatOrNull(worktree);
  if (st === null) return { ok: false, reason: 'root_missing' };
  if (st.isSymbolicLink()) return { ok: false, reason: 'root_symlink' };
  if (!st.isDirectory()) return { ok: false, reason: 'not_directory' };

  const realRoot = await realpath(worktree);
  if (realRoot === path.sep) return { ok: false, reason: 'filesystem_root' };

  const realHome = await realpathOrResolved(homeDir);
  if (worktree === path.resolve(homeDir) || realRoot === realHome || isInside(realHome, realRoot)) {
    return { ok: false, reason: 'home' };
  }

  const revParse = await runRead([
    '-C',
    realRoot,
    'rev-parse',
    '--path-format=absolute',
    '--show-toplevel',
    '--git-dir',
    '--git-common-dir',
  ]);
  const lines = revParse.stdout.split('\n').filter((l) => l.length > 0);
  if (revParse.exitCode !== 0 || lines.length !== 3) return { ok: false, reason: 'git_failed' };
  const [toplevel, gitDir, commonDir] = await Promise.all(lines.map(realpathOrResolved));
  if (toplevel !== realRoot) return { ok: false, reason: 'not_worktree_root' };
  if (gitDir === commonDir) return { ok: false, reason: 'primary' };
  // A linked worktree has a `.git` file; a `.git` directory means a primary checkout.
  const dotGit = await lstatOrNull(path.join(realRoot, '.git'));
  if (dotGit === null || !dotGit.isFile()) return { ok: false, reason: 'primary' };

  const list = await runRead(['-C', realRoot, 'worktree', 'list', '--porcelain', '-z']);
  if (list.exitCode !== 0) return { ok: false, reason: 'git_failed' };
  const worktrees = await Promise.all(parseWorktreeList(list.stdout).map(realpathOrResolved));
  if (!worktrees.includes(realRoot)) return { ok: false, reason: 'not_worktree_root' };

  const rootSt = await lstat(realRoot);
  return {
    ok: true,
    ctx: {
      realRoot,
      dev: rootSt.dev,
      ino: rootSt.ino,
      otherWorktrees: worktrees.filter((w) => w !== realRoot),
    },
  };
}

async function checkRootSafe(
  worktree: string,
  homeDir: string,
  runRead: GitReadFn,
): Promise<RootCheck> {
  try {
    return await checkRoot(worktree, homeDir, runRead);
  } catch {
    return { ok: false, reason: 'check_failed' };
  }
}

// ---------------------------------------------------------------------------------------
// Target

async function checkTargetFs(ctx: RootContext, rel: string): Promise<TargetCheck> {
  const abs = path.join(ctx.realRoot, rel);
  const relParent = path.dirname(abs);

  // The link or dir location itself must be reached without leaving the root.
  let realParent: string;
  try {
    realParent = await realpath(relParent);
  } catch (err) {
    if (isNotFound(err)) return { ok: false, gone: true };
    throw err;
  }
  if (realParent !== relParent || !isInsideOrEqual(realParent, ctx.realRoot)) {
    return { ok: false, gone: false, reason: 'outside_root' };
  }

  const st = await lstatOrNull(abs);
  if (st === null) return { ok: false, gone: true };
  let kind: TargetKind;
  if (st.isSymbolicLink()) kind = 'symlink';
  else if (st.isDirectory()) kind = 'dir';
  else return { ok: false, gone: false, reason: 'not_directory' };

  if (kind === 'dir') {
    const real = await realpath(abs);
    if (real !== abs || !isInside(real, ctx.realRoot)) {
      return { ok: false, gone: false, reason: 'outside_root' };
    }
  }
  if (st.dev !== ctx.dev) return { ok: false, gone: false, reason: 'other_device' };

  // Not a worktree root, not containing one, not inside one nested under this root.
  for (const w of ctx.otherWorktrees) {
    if (isInsideOrEqual(w, abs)) return { ok: false, gone: false, reason: 'nested_worktree' };
    if (isInside(w, ctx.realRoot) && isInsideOrEqual(abs, w)) {
      return { ok: false, gone: false, reason: 'nested_worktree' };
    }
  }
  // Any `.git` between the root and the target (or directly in the target) marks a nested
  // checkout, including one from another repository that `worktree list` cannot see.
  const gitMarkers: string[] = [];
  for (let dir = relParent; isInside(dir, ctx.realRoot); dir = path.dirname(dir)) {
    gitMarkers.push(path.join(dir, '.git'));
  }
  if (kind === 'dir') gitMarkers.push(path.join(abs, '.git'));
  for (const marker of gitMarkers) {
    if ((await lstatOrNull(marker)) !== null) {
      return { ok: false, gone: false, reason: 'nested_worktree' };
    }
  }

  return { ok: true, ident: { kind, dev: st.dev, ino: st.ino } };
}

async function checkTargetGit(
  ctx: RootContext,
  rel: string,
  runRead: GitReadFn,
): Promise<BuildDirSkipReason | null> {
  const tracked = await runRead(['-C', ctx.realRoot, 'ls-files', '-z', '--', rel]);
  if (tracked.exitCode !== 0) return 'git_failed';
  if (tracked.stdout !== '') return 'tracked';
  const untracked = await runRead([
    '-C',
    ctx.realRoot,
    'ls-files',
    '-z',
    '--others',
    '--exclude-standard',
    '--',
    rel,
  ]);
  if (untracked.exitCode !== 0) return 'git_failed';
  if (untracked.stdout !== '') return 'untracked';
  return null;
}

function sameIdentity(a: Identity, b: Identity): boolean {
  return a.kind === b.kind && a.dev === b.dev && a.ino === b.ino;
}

/**
 * Full target check: fs, then git, then fs again (so the last fs check is the one closest
 * to the removal) with the two fs views required to agree.
 */
async function checkTarget(
  ctx: RootContext,
  rel: string,
  runRead: GitReadFn,
): Promise<TargetCheck> {
  try {
    const first = await checkTargetFs(ctx, rel);
    if (!first.ok) return first;
    const gitReason = await checkTargetGit(ctx, rel, runRead);
    if (gitReason !== null) return { ok: false, gone: false, reason: gitReason };
    const last = await checkTargetFs(ctx, rel);
    if (!last.ok) return last;
    if (!sameIdentity(first.ident, last.ident))
      return { ok: false, gone: false, reason: 'changed' };
    return last;
  } catch {
    return { ok: false, gone: false, reason: 'check_failed' };
  }
}

// ---------------------------------------------------------------------------------------
// Nested-mount walk

type WalkCheck =
  { ok: true } | { ok: false; gone: true } | { ok: false; gone: false; reason: BuildDirSkipReason };

interface WalkState {
  dev: number;
  entriesLeft: number;
  deadline: number;
  /** Set once the walk must stop; the first reason wins. */
  stop: BuildDirSkipReason | null;
}

function knownNonDirectory(entry: {
  isFile(): boolean;
  isSymbolicLink(): boolean;
  isFIFO(): boolean;
  isSocket(): boolean;
  isCharacterDevice(): boolean;
  isBlockDevice(): boolean;
}): boolean {
  return (
    entry.isFile() ||
    entry.isSymbolicLink() ||
    entry.isFIFO() ||
    entry.isSocket() ||
    entry.isCharacterDevice() ||
    entry.isBlockDevice()
  );
}

/**
 * Scans one directory (streamed, so a single huge directory is bounded by the entry cap too)
 * and returns its subdirectories. fs.rm unlinks symlinks and other non-directories without
 * descending, so only real directories (by lstat, never following a link) are checked for
 * their device. Never throws: an error stops the whole walk as `check_failed`.
 */
async function scanDir(dir: string, state: WalkState): Promise<string[]> {
  const subdirs: string[] = [];
  try {
    let handle: Dir;
    try {
      handle = await opendir(dir);
    } catch (err) {
      if (isNotFound(err)) return subdirs; // Removed concurrently: nothing left to descend into.
      throw err;
    }
    // for-await closes the handle on every exit path, including break and throw.
    for await (const entry of handle) {
      if (state.stop !== null) break;
      state.entriesLeft -= 1;
      if (state.entriesLeft < 0 || Date.now() >= state.deadline) {
        state.stop = 'walk_limit';
        break;
      }
      if (knownNonDirectory(entry)) continue;
      const child = path.join(dir, entry.name);
      const st = await lstatOrNull(child);
      if (st === null || !st.isDirectory()) continue;
      if (st.dev !== state.dev) {
        state.stop = 'nested_mount';
        break;
      }
      subdirs.push(child);
    }
  } catch {
    if (state.stop === null) state.stop = 'check_failed';
  }
  return subdirs;
}

/**
 * Walks the whole tree under a directory target before fs.rm sees it and refuses the target
 * if any directory below it lives on a different device than the target itself. Bounded by
 * an entry cap and a time budget; hitting either refuses (the safe outcome) instead of
 * letting a huge tree stall the run.
 */
async function checkNoNestedMount(
  abs: string,
  ident: Identity,
  opts: ClearBuildDirsOptions,
): Promise<WalkCheck> {
  let rootSt: Stats | null;
  try {
    rootSt = await lstatOrNull(abs);
  } catch {
    return { ok: false, gone: false, reason: 'check_failed' };
  }
  if (rootSt === null) return { ok: false, gone: true };
  if (!rootSt.isDirectory() || rootSt.dev !== ident.dev || rootSt.ino !== ident.ino) {
    return { ok: false, gone: false, reason: 'changed' };
  }

  const state: WalkState = {
    dev: ident.dev,
    entriesLeft: opts.walkEntryCap ?? MAX_WALK_ENTRIES,
    deadline: Date.now() + (opts.walkTimeBudgetMs ?? WALK_TIME_BUDGET_MS),
    stop: null,
  };
  const pending: string[] = [abs];
  while (pending.length > 0 && state.stop === null) {
    if (Date.now() >= state.deadline) {
      state.stop = 'walk_limit';
      break;
    }
    const batch = pending.splice(Math.max(0, pending.length - WALK_BATCH));
    // One limiter slot per directory scan; the scan's own fs calls run sequentially inside it,
    // so the walk never holds more slots than dirs in flight and cannot deadlock the limiter.
    const found = await Promise.all(batch.map((dir) => fsLimiter.run(() => scanDir(dir, state))));
    for (const subdirs of found) {
      for (const d of subdirs) pending.push(d);
    }
  }
  if (state.stop !== null) return { ok: false, gone: false, reason: state.stop };
  return { ok: true };
}

// ---------------------------------------------------------------------------------------
// Entry point

interface Target {
  confirmed: string;
  rel: string;
  ident: Identity;
}

function isPermitLive(permit: ExecutionPermit): boolean {
  try {
    assertPermit(permit);
    return true;
  } catch {
    return false;
  }
}

/**
 * Clears the confirmed build directories of one linked worktree. Throws PermitError (before
 * any fs or git access) without a live permit. Every other outcome is reported per path.
 */
export async function clearBuildDirs(
  permit: ExecutionPermit,
  worktree: string,
  confirmedDeletePaths: readonly string[],
  opts: ClearBuildDirsOptions,
): Promise<ClearBuildDirsResult> {
  assertPermit(permit);
  if (!Array.isArray(confirmedDeletePaths) || confirmedDeletePaths.length > MAX_CONFIRMED_PATHS) {
    return { refused: 'invalid_path', results: [] };
  }
  const { runRead } = opts;
  const homeDir = opts.homeDir ?? homedir();

  const rootCheck = await checkRootSafe(worktree, homeDir, runRead);
  if (!rootCheck.ok) return { refused: rootCheck.reason, results: [] };
  const ctx = rootCheck.ctx;

  // Map confirmed paths to allowlisted root-relative paths (first confirmed path wins).
  const results: BuildDirResult[] = [];
  const byRel = new Map<string, string>();
  for (const confirmed of confirmedDeletePaths) {
    const rel = toRelPath(confirmed, [ctx.realRoot, worktree]);
    if (rel === null) {
      results.push({ path: String(confirmed), status: 'skipped_blocked', reason: 'invalid_path' });
    } else if (!byRel.has(rel)) {
      byRel.set(rel, confirmed);
    }
  }

  // Fresh candidates: real dirs from the lister; symlinks at an allowlisted location.
  let freshDirs: Set<string>;
  try {
    freshDirs = new Set(
      (await listBuildDirCandidates(ctx.realRoot, { runRead })).map((c) => c.path),
    );
  } catch {
    freshDirs = new Set();
  }

  // Initial check of every confirmed path.
  const targets: Target[] = [];
  for (const [rel, confirmed] of byRel) {
    const check = await checkTarget(ctx, rel, runRead);
    if (!check.ok) {
      results.push(
        check.gone
          ? { path: confirmed, relPath: rel, status: 'already_gone' }
          : { path: confirmed, relPath: rel, status: 'skipped_blocked', reason: check.reason },
      );
      continue;
    }
    const { kind } = check.ident;
    let isCandidate: boolean;
    try {
      isCandidate =
        kind === 'dir' ? freshDirs.has(rel) : await isAllowlistedLocation(ctx.realRoot, rel);
    } catch {
      isCandidate = false;
    }
    if (!isCandidate) {
      results.push({
        path: confirmed,
        relPath: rel,
        kind,
        status: 'skipped_blocked',
        reason: 'not_candidate',
      });
      continue;
    }
    targets.push({ confirmed, rel, ident: check.ident });
  }

  const runBefore = targets.length > 0 ? await freeBytes(ctx.realRoot) : null;
  for (const target of targets) {
    const base = { path: target.confirmed, relPath: target.rel, kind: target.ident.kind };
    if (!isPermitLive(permit)) {
      results.push({ ...base, status: 'skipped_cancelled', reason: 'cancelled' });
      continue;
    }
    const abs = path.join(ctx.realRoot, target.rel);
    if (opts.beforeRecheck) await opts.beforeRecheck(abs);

    // Refuse a directory with a mount anywhere inside it. Runs before the full re-check so
    // that re-check (and its identity comparison) stays the last step before the removal.
    if (target.ident.kind === 'dir') {
      const walk = await checkNoNestedMount(abs, target.ident, opts);
      if (!walk.ok) {
        if (walk.gone) {
          results.push({ ...base, status: 'already_gone' });
        } else {
          const status = walk.reason === 'changed' ? 'skipped_changed' : 'skipped_blocked';
          results.push({ ...base, status, reason: walk.reason });
        }
        continue;
      }
    }

    // Re-check everything, immediately before the removal.
    const again = await checkRootSafe(worktree, homeDir, runRead);
    if (
      !again.ok ||
      again.ctx.realRoot !== ctx.realRoot ||
      again.ctx.dev !== ctx.dev ||
      again.ctx.ino !== ctx.ino
    ) {
      results.push({ ...base, status: 'skipped_changed', reason: 'root_changed' });
      continue;
    }
    // The location must still be allowlisted; every other candidate property (real dir,
    // contained, nothing tracked or untracked) is re-verified by checkTarget below.
    let allowlisted: boolean;
    try {
      allowlisted = await isAllowlistedLocation(ctx.realRoot, target.rel);
    } catch {
      allowlisted = false;
    }
    const recheck = await checkTarget(again.ctx, target.rel, runRead);
    if (!recheck.ok) {
      results.push(
        recheck.gone
          ? { ...base, status: 'already_gone' }
          : { ...base, status: 'skipped_changed', reason: recheck.reason },
      );
      continue;
    }
    if (!sameIdentity(recheck.ident, target.ident)) {
      results.push({ ...base, status: 'skipped_changed', reason: 'changed' });
      continue;
    }
    if (!allowlisted) {
      results.push({ ...base, status: 'skipped_changed', reason: 'not_candidate' });
      continue;
    }

    const before = await freeBytes(ctx.realRoot);
    try {
      if (recheck.ident.kind === 'symlink') {
        // The link only; its target is never followed.
        await unlink(abs);
      } else {
        // fs.rm lstat()s each entry and unlinks symlinks rather than following them; the walk
        // above verified that no directory below this one is on another device.
        await rm(abs, { recursive: true, force: false, maxRetries: 0 });
      }
      const freed = freedBetween(before, await freeBytes(ctx.realRoot));
      results.push({
        ...base,
        status: 'removed',
        ...(freed !== undefined ? { measuredFreedBytes: freed } : {}),
      });
    } catch (err) {
      if (isNotFound(err)) {
        results.push({ ...base, status: 'already_gone' });
      } else {
        const freed = freedBetween(before, await freeBytes(ctx.realRoot));
        results.push({
          ...base,
          status: 'failed',
          error: errCode(err) ?? (err instanceof Error ? err.message : 'unknown error'),
          ...(freed !== undefined ? { measuredFreedBytes: freed } : {}),
        });
      }
    }
  }

  if (targets.length === 0) return { results, measuredFreedBytes: 0 };
  const runFreed = freedBetween(runBefore, await freeBytes(ctx.realRoot));
  return { results, ...(runFreed !== undefined ? { measuredFreedBytes: runFreed } : {}) };
}
