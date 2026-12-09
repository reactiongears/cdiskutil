// Scan scratch dirs for `git merge-tree --write-tree` objects (spec 4.1).
//
// One of the two modules allowed to call fs.rm (the other is build-dirs). It removes only
// a real directory (not a symlink) whose realpath sits directly under realpath(os.tmpdir())
// and whose name starts with SCRATCH_PREFIX.
import { lstat, mkdtemp, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

export const SCRATCH_PREFIX = 'cdu-mt-';

/** Thrown when a path is not a scratch dir this module may remove. */
export class ScratchDirRefusedError extends Error {
  constructor(reason: string) {
    super(`scratch dir removal refused: ${reason}`);
    this.name = 'ScratchDirRefusedError';
  }
}

function isNotFound(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/** Creates a fresh cdu-mt-* dir under os.tmpdir() and returns its realpath. */
export async function createScratchDir(): Promise<string> {
  const created = await mkdtemp(path.join(tmpdir(), SCRATCH_PREFIX));
  return realpath(created);
}

/**
 * Returns the realpath to remove, or null when `dir` no longer exists.
 * Throws ScratchDirRefusedError when `dir` is not a removable scratch dir.
 */
async function checkScratchDir(dir: string): Promise<string | null> {
  if (typeof dir !== 'string' || dir.includes('\0') || !path.isAbsolute(dir)) {
    throw new ScratchDirRefusedError('not an absolute path');
  }
  let st;
  try {
    st = await lstat(dir);
  } catch (err) {
    if (isNotFound(err)) return null;
    throw err;
  }
  if (st.isSymbolicLink()) throw new ScratchDirRefusedError('path is a symlink');
  if (!st.isDirectory()) throw new ScratchDirRefusedError('path is not a directory');

  const real = await realpath(dir);
  const realTmp = await realpath(tmpdir());
  if (path.dirname(real) !== realTmp) {
    throw new ScratchDirRefusedError('not directly under the temp dir');
  }
  if (!path.basename(real).startsWith(SCRATCH_PREFIX)) {
    throw new ScratchDirRefusedError(`name does not start with ${SCRATCH_PREFIX}`);
  }
  return real;
}

/** Removes a scratch dir. A dir that is already gone is not an error. */
export async function removeScratchDir(dir: string): Promise<void> {
  const real = await checkScratchDir(dir);
  if (real === null) return;
  await rm(real, { recursive: true, force: true });
}

export interface SweepOptions {
  /** Only remove dirs whose mtime is at least this old (protects a concurrent scan). */
  minAgeMs?: number;
  now?: number;
}

/** Removes leftover cdu-mt-* dirs under os.tmpdir(). Returns how many were removed. */
export async function sweepScratchDirs(opts: SweepOptions = {}): Promise<number> {
  const minAgeMs = opts.minAgeMs ?? 0;
  const now = opts.now ?? Date.now();
  const realTmp = await realpath(tmpdir());
  let removed = 0;
  for (const name of await readdir(realTmp)) {
    if (!name.startsWith(SCRATCH_PREFIX)) continue;
    const candidate = path.join(realTmp, name);
    try {
      const st = await lstat(candidate);
      // `now` is whole milliseconds but mtimeMs has sub-ms precision, so a dir created in the
      // same millisecond reads as slightly "from the future". With no minimum age, remove it.
      if (minAgeMs > 0 && now - st.mtimeMs < minAgeMs) continue;
      const real = await checkScratchDir(candidate);
      if (real === null) continue;
      await rm(real, { recursive: true, force: true });
      removed += 1;
    } catch (err) {
      // A symlink, a plain file or a dir that vanished mid-sweep is skipped, not removed.
      if (err instanceof ScratchDirRefusedError || isNotFound(err)) continue;
      throw err;
    }
  }
  return removed;
}
