// Build-dir candidates (spec 5.2). Lists the allowlisted build directories at a worktree
// root plus those of the package roots named in the root package.json `workspaces` field, and
// keeps only the ones with nothing tracked and no untracked, non-ignored work inside.
// Read-only: it lists, it never deletes. The deletion guards live in CDU027 and repeat these
// checks immediately before any removal.
import type { Dirent } from 'node:fs';
import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { BUILD_DIR_NAMES } from '../../shared/contracts/policy';
import { fsLimiter } from './fs-limiter';

export type BuildDirName = (typeof BUILD_DIR_NAMES)[number];

export interface BuildDirCandidate {
  name: BuildDirName;
  /** Root-relative posix path, e.g. `node_modules` or `packages/a/node_modules`. */
  path: string;
}

/** The git read runner: argv without the `git` token (the caller binds the binary). */
export type GitReadFn = (
  argv: readonly string[],
) => Promise<{ exitCode: number | null; stdout: string }>;

export interface ListBuildDirCandidatesOptions {
  runRead: GitReadFn;
}

const MAX_PACKAGE_JSON_BYTES = 1024 * 1024;
const MAX_WORKSPACE_ENTRIES = 200;
const MAX_PACKAGE_ROOTS = 1000;
const MAX_ENTRY_LENGTH = 512;
/** Characters git would read as pathspec magic or a glob, plus separators we never accept. */
const UNSAFE_SEGMENT_RE = /[*?[\]{}()!\\:\0\n\r]/;

function isErrorWithCode(err: unknown, codes: readonly string[]): boolean {
  if (typeof err !== 'object' || err === null || !('code' in err)) return false;
  const code = (err as { code: unknown }).code;
  return typeof code === 'string' && codes.includes(code);
}

function isSafeSegment(seg: string): boolean {
  return (
    seg.length > 0 &&
    seg !== '.' &&
    seg !== '..' &&
    seg !== '.git' &&
    seg !== 'node_modules' &&
    !UNSAFE_SEGMENT_RE.test(seg)
  );
}

/**
 * Normalizes one workspaces entry to `{ dir, glob }` or null when it is not accepted.
 * Accepted: explicit relative dirs (`packages/a`) and `dir/*` globs. Rejected: anything with
 * '..', an absolute path, '**', negation, or any other glob/pathspec character.
 */
export function parseWorkspaceEntry(entry: unknown): { dir: string; glob: boolean } | null {
  if (typeof entry !== 'string' || entry.length === 0 || entry.length > MAX_ENTRY_LENGTH) {
    return null;
  }
  if (entry.includes('..') || entry.includes('**')) return null;
  if (entry.startsWith('/') || entry.startsWith('~') || /^[A-Za-z]:/.test(entry)) return null;
  if (path.isAbsolute(entry)) return null;

  const cleaned = entry.replace(/^(\.\/)+/, '').replace(/\/+$/, '');
  if (cleaned === '' || cleaned === '.') return null;
  const segments = cleaned.split('/');
  const last = segments[segments.length - 1];
  const glob = last === '*';
  const literal = glob ? segments.slice(0, -1) : segments;
  if (glob && literal.length === 0) return null; // bare `*` would scan the whole root
  if (!literal.every(isSafeSegment)) return null;
  return { dir: literal.join('/'), glob };
}

async function isRealDirectory(abs: string): Promise<boolean> {
  try {
    const st = await fsLimiter.run(() => lstat(abs));
    return st.isDirectory() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

async function readWorkspaceEntries(root: string): Promise<unknown[]> {
  const file = path.join(root, 'package.json');
  let raw: string;
  try {
    raw = await fsLimiter.run(async () => {
      const st = await lstat(file);
      if (!st.isFile() || st.size > MAX_PACKAGE_JSON_BYTES) return '';
      return readFile(file, 'utf8');
    });
  } catch {
    return [];
  }
  if (raw === '') return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (typeof parsed !== 'object' || parsed === null) return [];
  const ws = (parsed as { workspaces?: unknown }).workspaces;
  let entries: unknown;
  if (Array.isArray(ws)) entries = ws;
  else if (typeof ws === 'object' && ws !== null) entries = (ws as { packages?: unknown }).packages;
  return Array.isArray(entries) ? entries.slice(0, MAX_WORKSPACE_ENTRIES) : [];
}

/**
 * Root-relative posix paths of the workspace package roots (existing real directories only),
 * sorted, excluding the root itself.
 */
export async function listWorkspacePackageRoots(root: string): Promise<string[]> {
  const found = new Set<string>();
  for (const entry of await readWorkspaceEntries(root)) {
    const parsed = parseWorkspaceEntry(entry);
    if (!parsed) continue;
    if (!parsed.glob) {
      if (await isRealDirectory(path.join(root, parsed.dir))) found.add(parsed.dir);
      continue;
    }
    const base = path.join(root, parsed.dir);
    if (!(await isRealDirectory(base))) continue;
    let children: Dirent[];
    try {
      children = await fsLimiter.run(() => readdir(base, { withFileTypes: true }));
    } catch (err) {
      if (isErrorWithCode(err, ['EACCES', 'EPERM', 'ENOENT', 'ENOTDIR'])) continue;
      throw err;
    }
    for (const child of children) {
      // Dirent.isDirectory() is false for a symlink, so symlinked packages are skipped.
      if (child.isDirectory() && isSafeSegment(child.name)) {
        found.add(`${parsed.dir}/${child.name}`);
      }
    }
    if (found.size >= MAX_PACKAGE_ROOTS) break;
  }
  return [...found].sort().slice(0, MAX_PACKAGE_ROOTS);
}

/** True when `abs` exists as a real directory whose realpath stays inside `realRoot`. */
async function isContainedRealDir(abs: string, realRoot: string): Promise<boolean> {
  if (!(await isRealDirectory(abs))) return false;
  try {
    const real = await fsLimiter.run(() => realpath(abs));
    return real.startsWith(realRoot + path.sep);
  } catch {
    return false;
  }
}

/** Nothing tracked and no untracked non-ignored file under `rel`; fails closed on any error. */
async function hasNoTrackedOrUntracked(
  root: string,
  rel: string,
  runRead: GitReadFn,
): Promise<boolean> {
  try {
    const [tracked, untracked] = await Promise.all([
      runRead(['-C', root, 'ls-files', '-z', '--', rel]),
      runRead(['-C', root, 'ls-files', '-z', '--others', '--exclude-standard', '--', rel]),
    ]);
    return (
      tracked.exitCode === 0 &&
      untracked.exitCode === 0 &&
      tracked.stdout === '' &&
      untracked.stdout === ''
    );
  } catch {
    return false;
  }
}

/**
 * Qualified build-dir candidates under `root` (an absolute, clean worktree root), sorted by path.
 * A candidate is a real directory (not a symlink) named in BUILD_DIR_NAMES at the root or at a
 * workspace package root.
 */
export async function listBuildDirCandidates(
  root: string,
  opts: ListBuildDirCandidatesOptions,
): Promise<BuildDirCandidate[]> {
  let realRoot: string;
  try {
    realRoot = await realpath(root);
  } catch {
    return [];
  }
  const packageRoots = ['', ...(await listWorkspacePackageRoots(root))];

  const existing: BuildDirCandidate[] = [];
  await Promise.all(
    packageRoots.flatMap((pkg) =>
      BUILD_DIR_NAMES.map(async (name) => {
        const rel = pkg === '' ? name : `${pkg}/${name}`;
        if (await isContainedRealDir(path.join(root, rel), realRoot)) {
          existing.push({ name, path: rel });
        }
      }),
    ),
  );

  const qualified = await Promise.all(
    existing.map(async (candidate) =>
      (await hasNoTrackedOrUntracked(root, candidate.path, opts.runRead)) ? candidate : null,
    ),
  );
  return qualified
    .filter((c): c is BuildDirCandidate => c !== null)
    .sort((a, b) => a.path.localeCompare(b.path));
}
