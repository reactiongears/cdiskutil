// Size walk (spec 4.2). Measures a worktree without ever changing it: lstat only (bigint),
// no symlink following, no device crossing, allocated bytes (st_blocks * 512), hardlinks
// deduped by (dev, ino) for entries with nlink > 1. Skips `.git` directories and excluded
// nested worktree roots; a linked worktree's `.git` *file* is counted. Lives in src/node so
// main can reuse it. This module never deletes or writes anything.
import type { BigIntStats } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import path from 'node:path';
import { BUILD_DIR_NAMES } from '../../shared/contracts/policy';
import {
  BREAKDOWN_MAX_ENTRIES,
  type BreakdownEntry,
  type BuildDirEntry,
} from '../../shared/contracts/scan';
import { fsLimiter, type FsLimiter } from './fs-limiter';

export { BREAKDOWN_MAX_ENTRIES };
export const BREAKDOWN_MAX_DEPTH = 8;
/** Folders below this fraction of the worktree total are dropped (depth-1 folders are kept). */
export const BREAKDOWN_MIN_FRACTION = 0.001;
export const DEFAULT_PROGRESS_INTERVAL_MS = 100;

/** The two fs calls the walk makes; injectable so tests can simulate EPERM. */
export interface WalkFs {
  lstat(p: string): Promise<BigIntStats>;
  readdir(p: string): Promise<string[]>;
}

const defaultFs: WalkFs = {
  lstat: (p) => lstat(p, { bigint: true }),
  readdir: (p) => readdir(p),
};

export interface SizeWalkOptions {
  signal?: AbortSignal;
  /** Called with the running byte total and the path being visited (throttled). */
  onProgress?: (bytes: number, currentPath: string) => void;
  /** Minimum ms between progress calls; 0 reports on every entry. */
  progressIntervalMs?: number;
  /** Absolute paths of nested worktree roots to leave out of the total. */
  excludeRoots?: readonly string[];
  /**
   * Root-relative posix paths whose direct BUILD_DIR_NAMES children are reported in
   * `buildDirs` ('' is the walk root). Defaults to [''].
   */
  buildDirRoots?: readonly string[];
  /** Defaults to the process-wide fsLimiter. */
  limiter?: FsLimiter;
  /** Test seam. */
  fs?: Partial<WalkFs>;
}

export interface SizeWalkResult {
  /** Allocated bytes under the root, hardlinks counted once. */
  totalBytes: number;
  /** Largest folders at depth <= 8 (root-relative), at most 400, biggest first.
   * Folders under 0.1% of the total are dropped except at depth 1; an ancestor always
   * precedes its descendants, so the list is ancestor-closed. */
  breakdown: BreakdownEntry[];
  /** Allowlisted build dirs at the listed roots, with their allocated bytes. */
  buildDirs: BuildDirEntry[];
  /** Sum of buildDirs sizes: the "up to" reclaimable figure. */
  buildDirBytes: number;
  /** Absolute paths that raised EACCES or EPERM; the walk continued past them. */
  deniedPaths: string[];
  /** true when the walk was aborted or hit an unexpected fs error before finishing. */
  partial: boolean;
}

interface Acc {
  bytes: number;
}

const BUILD_NAMES: ReadonlySet<string> = new Set(BUILD_DIR_NAMES);

function errorCode(err: unknown): string | undefined {
  if (typeof err === 'object' && err !== null && 'code' in err) {
    const code = (err as { code: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

function isBuildDirName(name: string): name is (typeof BUILD_DIR_NAMES)[number] {
  return BUILD_NAMES.has(name);
}

function normalizeRel(rel: string): string {
  return rel.replace(/^\.?\/+/, '').replace(/\/+$/, '');
}

export async function sizeWalk(root: string, opts: SizeWalkOptions = {}): Promise<SizeWalkResult> {
  const limiter = opts.limiter ?? fsLimiter;
  const fsOps: WalkFs = {
    lstat: opts.fs?.lstat ?? defaultFs.lstat,
    readdir: opts.fs?.readdir ?? defaultFs.readdir,
  };
  const signal = opts.signal;
  const interval = opts.progressIntervalMs ?? DEFAULT_PROGRESS_INTERVAL_MS;
  const excluded = new Set((opts.excludeRoots ?? []).map((p) => path.resolve(p)));
  const buildRoots = new Set((opts.buildDirRoots ?? ['']).map(normalizeRel));

  const totalAcc: Acc = { bytes: 0 };
  const folders = new Map<string, Acc>();
  const builds = new Map<string, { name: (typeof BUILD_DIR_NAMES)[number]; acc: Acc }>();
  const denied: string[] = [];
  const hardlinks = new Set<string>();
  let partial = false;
  let rootDev: bigint | null = null;
  let lastProgressAt = 0;

  const isAborted = (): boolean => signal?.aborted === true;

  function report(currentPath: string): void {
    if (!opts.onProgress) return;
    const now = Date.now();
    if (interval > 0 && now - lastProgressAt < interval) return;
    lastProgressAt = now;
    try {
      opts.onProgress(totalAcc.bytes, currentPath);
    } catch {
      // A broken progress listener must not corrupt the measurement.
    }
  }

  /** One limited fs call. Returns undefined on abort or any error (recorded as appropriate). */
  async function guarded<T>(p: string, fn: () => Promise<T>): Promise<T | undefined> {
    if (isAborted()) {
      partial = true;
      return undefined;
    }
    return limiter.run(async () => {
      // Queued calls bail out here once the walk is aborted, so abort resolves promptly.
      if (isAborted()) {
        partial = true;
        return undefined;
      }
      try {
        return await fn();
      } catch (err) {
        const code = errorCode(err);
        if (code === 'EACCES' || code === 'EPERM') denied.push(p);
        else if (code !== 'ENOENT' && code !== 'ENOTDIR') partial = true;
        return undefined;
      }
    });
  }

  function add(bytes: number, accs: readonly Acc[]): void {
    for (const acc of accs) acc.bytes += bytes;
  }

  async function visit(
    abs: string,
    name: string,
    parentRel: string,
    depth: number,
    accs: readonly Acc[],
  ): Promise<void> {
    if (isAborted()) {
      partial = true;
      return;
    }
    if (excluded.has(abs)) return;
    const st = await guarded(abs, () => fsOps.lstat(abs));
    if (!st) return;

    const rel = depth === 0 ? '' : parentRel === '' ? name : `${parentRel}/${name}`;
    const bytes = Number(st.blocks * 512n);

    if (!st.isDirectory()) {
      // Only entries with nlink > 1 can share storage, so only those are tracked.
      if (st.nlink > 1n) {
        const key = `${st.dev}:${st.ino}`;
        if (hardlinks.has(key)) return;
        hardlinks.add(key);
      }
      add(bytes, accs);
      report(abs);
      return;
    }

    if (depth === 0) rootDev = st.dev;
    else if (name === '.git') return;
    else if (st.dev !== rootDev) return; // never cross devices

    const childAccs: Acc[] = [...accs];
    if (depth >= 1 && depth <= BREAKDOWN_MAX_DEPTH) {
      const acc: Acc = { bytes: 0 };
      folders.set(rel, acc);
      childAccs.push(acc);
    }
    if (depth >= 1 && isBuildDirName(name) && buildRoots.has(parentRel)) {
      const acc: Acc = { bytes: 0 };
      builds.set(rel, { name, acc });
      childAccs.push(acc);
    }
    add(bytes, childAccs);
    report(abs);

    const names = await guarded(abs, () => fsOps.readdir(abs));
    if (!names) return;
    await Promise.all(
      names.map((child) => visit(path.join(abs, child), child, rel, depth + 1, childAccs)),
    );
  }

  await visit(path.resolve(root), path.basename(root), '', 0, [totalAcc]);
  report(root);

  const breakdown: BreakdownEntry[] = [...folders.entries()]
    .map(([p, acc]) => ({ path: p, sizeBytes: acc.bytes }))
    .filter((e) => !e.path.includes('/') || e.sizeBytes >= totalAcc.bytes * BREAKDOWN_MIN_FRACTION)
    .sort(
      (a, b) =>
        b.sizeBytes - a.sizeBytes ||
        a.path.length - b.path.length ||
        (a.path < b.path ? -1 : a.path > b.path ? 1 : 0),
    )
    .slice(0, BREAKDOWN_MAX_ENTRIES);

  const buildDirs: BuildDirEntry[] = [...builds.entries()]
    .map(([p, { name, acc }]) => ({ name, path: p, sizeBytes: acc.bytes }))
    .sort((a, b) => a.path.localeCompare(b.path));

  return {
    totalBytes: totalAcc.bytes,
    breakdown,
    buildDirs,
    buildDirBytes: buildDirs.reduce((sum, b) => sum + b.sizeBytes, 0),
    deniedPaths: [...new Set(denied)].sort(),
    partial,
  };
}
