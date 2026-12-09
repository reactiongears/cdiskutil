import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createScratchDir,
  removeScratchDir,
  SCRATCH_PREFIX,
  ScratchDirRefusedError,
  sweepScratchDirs,
} from '../scratch-dir';

const cleanup: string[] = [];
afterEach(async () => {
  for (const p of cleanup.splice(0)) await rm(p, { recursive: true, force: true });
});

async function track(p: string): Promise<string> {
  cleanup.push(p);
  return p;
}

describe('createScratchDir / removeScratchDir', () => {
  it('creates a cdu-mt-* realpath directly under the temp dir and removes it', async () => {
    const dir = await track(await createScratchDir());
    expect(path.basename(dir).startsWith(SCRATCH_PREFIX)).toBe(true);
    expect(path.dirname(dir)).toBe(await realpath(tmpdir()));
    await writeFile(path.join(dir, 'obj'), 'x');
    await mkdir(path.join(dir, 'ab'));
    await removeScratchDir(dir);
    expect(existsSync(dir)).toBe(false);
  });

  it('is a no-op for a dir that is already gone', async () => {
    const dir = await createScratchDir();
    await removeScratchDir(dir);
    await expect(removeScratchDir(dir)).resolves.toBeUndefined();
  });

  it('refuses a path outside the temp dir', async () => {
    const outer = await track(await mkdtemp(path.join(tmpdir(), 'cdu-test-outer-')));
    const nested = path.join(outer, `${SCRATCH_PREFIX}nested`);
    await mkdir(nested);
    await expect(removeScratchDir(nested)).rejects.toBeInstanceOf(ScratchDirRefusedError);
    expect(existsSync(nested)).toBe(true);
    await expect(removeScratchDir(process.cwd())).rejects.toBeInstanceOf(ScratchDirRefusedError);
  });

  it('refuses a dir without the prefix', async () => {
    const dir = await track(await mkdtemp(path.join(tmpdir(), 'cdu-other-')));
    await expect(removeScratchDir(dir)).rejects.toBeInstanceOf(ScratchDirRefusedError);
    expect(existsSync(dir)).toBe(true);
  });

  it('refuses a symlink to a scratch dir, and a scratch-named symlink to elsewhere', async () => {
    const real = await track(await createScratchDir());
    const link = await track(
      path.join(await realpath(tmpdir()), `${SCRATCH_PREFIX}link-${process.pid}`),
    );
    await symlink(real, link);
    await expect(removeScratchDir(link)).rejects.toBeInstanceOf(ScratchDirRefusedError);
    expect(existsSync(real)).toBe(true);

    const victim = await track(await mkdtemp(path.join(tmpdir(), 'cdu-victim-')));
    const link2 = await track(
      path.join(await realpath(tmpdir()), `${SCRATCH_PREFIX}evil-${process.pid}`),
    );
    await symlink(victim, link2);
    await expect(removeScratchDir(link2)).rejects.toBeInstanceOf(ScratchDirRefusedError);
    expect(existsSync(victim)).toBe(true);
  });

  it('refuses relative paths and plain files', async () => {
    await expect(removeScratchDir(`${SCRATCH_PREFIX}x`)).rejects.toBeInstanceOf(
      ScratchDirRefusedError,
    );
    const file = await track(
      path.join(await realpath(tmpdir()), `${SCRATCH_PREFIX}file-${process.pid}`),
    );
    await writeFile(file, 'x');
    await expect(removeScratchDir(file)).rejects.toBeInstanceOf(ScratchDirRefusedError);
    expect(existsSync(file)).toBe(true);
  });
});

describe('sweepScratchDirs', () => {
  it('removes old scratch dirs only, skipping symlinks and young dirs', async () => {
    const old = await track(await createScratchDir());
    const young = await track(await createScratchDir());
    const victim = await track(await mkdtemp(path.join(tmpdir(), 'cdu-victim-')));
    const link = await track(
      path.join(await realpath(tmpdir()), `${SCRATCH_PREFIX}sweeplink-${process.pid}`),
    );
    await symlink(victim, link);
    const now = Date.now();
    const hourAgo = new Date(now - 3_600_000);
    await utimes(old, hourAgo, hourAgo);

    const removed = await sweepScratchDirs({ minAgeMs: 600_000, now });
    expect(removed).toBeGreaterThanOrEqual(1);
    expect(existsSync(old)).toBe(false);
    expect(existsSync(young)).toBe(true);
    expect(existsSync(victim)).toBe(true);
    expect(existsSync(link)).toBe(true);
  });

  it('with no minimum age removes a dir whose mtime is newer than `now`', async () => {
    const fresh = await track(await createScratchDir());
    const future = new Date(Date.now() + 5_000);
    await utimes(fresh, future, future);

    const removed = await sweepScratchDirs({ now: Date.now() });
    expect(removed).toBeGreaterThanOrEqual(1);
    expect(existsSync(fresh)).toBe(false);
  });
});
