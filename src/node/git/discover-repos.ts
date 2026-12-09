// Repo discovery (spec 4.1): merges Claude project cwds, a bounded-depth search of the dev
// roots and user-added paths, resolves each with `git rev-parse --git-common-dir` and
// dedupes by the realpathed common dir. Cwds are deduped and nonexistent ones skipped
// before any git call. EACCES / EPERM are collected in deniedPaths and never fatal.
import type { Dirent } from 'node:fs';
import { readdir, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { runRead } from '../exec/run-command';
import { isDeniedError, readClaudeProjectCwds } from './claude-projects';

export const DEFAULT_DEV_ROOT_DEPTH = 4;
const REV_PARSE_CONCURRENCY = 8;
const REV_PARSE_TIMEOUT_MS = 10_000;

export interface DiscoverReposOptions {
  /** Absolute path of the git binary (from ToolLocator). */
  gitPath: string;
  /** Home directory holding `.claude/projects`; injectable for tests. */
  home?: string;
  devRoots?: readonly string[];
  /** Search depth below each dev root; the root itself is depth 0. */
  maxDepth?: number;
  addedPaths?: readonly string[];
  signal?: AbortSignal;
}

export interface DiscoveredRepo {
  /** Realpath of the shared git common dir (the dedupe key). */
  commonDir: string;
  /** Every candidate path (cwd, dev-root hit, added path) that resolved to it. */
  paths: string[];
}

export interface DiscoverReposResult {
  repos: DiscoveredRepo[];
  deniedPaths: string[];
  /** True when the signal aborted the search; repos then holds partial results. */
  aborted: boolean;
}

/** Bounded-depth search for directories containing `.git`; never follows symlinks. */
async function findRepoDirs(
  root: string,
  maxDepth: number,
  signal: AbortSignal | undefined,
  denied: Set<string>,
): Promise<string[]> {
  const found: string[] = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (signal?.aborted) return;
    let entries: Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (err) {
      if (isDeniedError(err)) denied.add(dir);
      return;
    }
    if (entries.some((e) => e.name === '.git')) {
      found.push(dir);
      return; // nested repos are separate discoveries only when listed on their own
    }
    if (depth >= maxDepth) return;
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (signal?.aborted) return;
      // Dirent.isDirectory() is false for symlinks, so links are never followed.
      if (!entry.isDirectory()) continue;
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      await walk(path.join(dir, entry.name), depth + 1);
    }
  };
  await walk(root, 0);
  return found;
}

async function existingDirectory(p: string, denied: Set<string>): Promise<boolean> {
  try {
    return (await stat(p)).isDirectory();
  } catch (err) {
    if (isDeniedError(err)) denied.add(p);
    return false;
  }
}

function isAbortError(err: unknown): boolean {
  return (err as { name?: unknown } | null)?.name === 'AbortError';
}

type Resolution = { commonDir: string } | null;

async function resolveCommonDir(
  candidate: string,
  opts: DiscoverReposOptions,
  denied: Set<string>,
): Promise<Resolution> {
  try {
    const res = await runRead('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      binaryPath: opts.gitPath,
      cwd: candidate,
      timeoutMs: REV_PARSE_TIMEOUT_MS,
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    if (res.exitCode !== 0 || res.timedOut) return null;
    const commonDir = res.stdout.trim();
    if (commonDir.length === 0 || !path.isAbsolute(commonDir)) return null;
    return { commonDir: await realpath(commonDir) };
  } catch (err) {
    if (isAbortError(err)) throw err;
    if (isDeniedError(err) || /\b(EACCES|EPERM)\b/.test((err as Error).message)) {
      denied.add(candidate);
    }
    return null;
  }
}

export async function discoverRepos(opts: DiscoverReposOptions): Promise<DiscoverReposResult> {
  const { signal } = opts;
  const denied = new Set<string>();
  const finish = (repos: DiscoveredRepo[], aborted: boolean): DiscoverReposResult => ({
    repos,
    deniedPaths: [...denied].sort(),
    aborted,
  });
  if (signal?.aborted) return finish([], true);

  const claude = await readClaudeProjectCwds({
    home: opts.home ?? homedir(),
    ...(signal ? { signal } : {}),
  });
  for (const p of claude.deniedPaths) denied.add(p);

  const maxDepth = opts.maxDepth ?? DEFAULT_DEV_ROOT_DEPTH;
  const devHits: string[] = [];
  for (const root of opts.devRoots ?? []) {
    if (signal?.aborted) break;
    devHits.push(...(await findRepoDirs(path.resolve(root), maxDepth, signal, denied)));
  }
  if (signal?.aborted) return finish([], true);

  // Dedupe candidates by path, then drop the ones that no longer exist, before any git call.
  const unique = [
    ...new Set(
      [...claude.cwds, ...devHits, ...(opts.addedPaths ?? [])].map((p) => path.resolve(p)),
    ),
  ];
  const candidates: string[] = [];
  for (const candidate of unique) {
    if (signal?.aborted) return finish([], true);
    if (await existingDirectory(candidate, denied)) candidates.push(candidate);
  }

  // Bounded-concurrency rev-parse; results keep candidate order.
  const resolutions: Resolution[] = new Array<Resolution>(candidates.length).fill(null);
  let next = 0;
  let aborted = false;
  const worker = async (): Promise<void> => {
    while (!aborted && !signal?.aborted) {
      const index = next++;
      if (index >= candidates.length) return;
      try {
        resolutions[index] = await resolveCommonDir(candidates[index] as string, opts, denied);
      } catch {
        aborted = true; // AbortError: stop promptly
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(REV_PARSE_CONCURRENCY, candidates.length) }, worker),
  );
  aborted = aborted || signal?.aborted === true;

  const byCommonDir = new Map<string, DiscoveredRepo>();
  resolutions.forEach((resolution, index) => {
    if (resolution === null) return;
    const existing = byCommonDir.get(resolution.commonDir);
    const candidate = candidates[index] as string;
    if (existing) existing.paths.push(candidate);
    else
      byCommonDir.set(resolution.commonDir, {
        commonDir: resolution.commonDir,
        paths: [candidate],
      });
  });
  return finish([...byCommonDir.values()], aborted);
}
