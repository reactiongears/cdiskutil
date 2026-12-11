import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { FsLimiter, fsLimiter } from '../fs-limiter';
import { BREAKDOWN_MAX_ENTRIES, sizeWalk } from '../size-walk';

let base: string;
let counter = 0;

beforeAll(async () => {
  base = await realpath(await mkdtemp(path.join(tmpdir(), 'cdu-size-walk-')));
});

afterAll(async () => {
  await rm(base, { recursive: true, force: true });
});

async function newDir(name: string): Promise<string> {
  counter += 1;
  const dir = path.join(base, `${counter}-${name}`);
  await mkdir(dir, { recursive: true });
  return dir;
}

async function put(file: string, bytes: number): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, Buffer.alloc(bytes, 1));
}

async function allocated(p: string): Promise<number> {
  return Number((await lstat(p, { bigint: true })).blocks * 512n);
}

describe('sizeWalk totals', () => {
  it('counts allocated bytes of files and directories', async () => {
    const root = await newDir('basic');
    await put(path.join(root, 'a.bin'), 300_000);
    await put(path.join(root, 'sub', 'b.bin'), 100_000);
    const res = await sizeWalk(root);
    const expected =
      (await allocated(root)) +
      (await allocated(path.join(root, 'a.bin'))) +
      (await allocated(path.join(root, 'sub'))) +
      (await allocated(path.join(root, 'sub', 'b.bin')));
    expect(res.totalBytes).toBe(expected);
    expect(res.partial).toBe(false);
    expect(res.deniedPaths).toEqual([]);
  });

  it('counts hardlinked files once', async () => {
    const withLink = await newDir('hl-with');
    const without = await newDir('hl-without');
    await put(path.join(withLink, 'big.bin'), 1_000_000);
    await link(path.join(withLink, 'big.bin'), path.join(withLink, 'alias.bin'));
    await mkdir(path.join(withLink, 'other'));
    await link(path.join(withLink, 'big.bin'), path.join(withLink, 'other', 'again.bin'));
    await put(path.join(without, 'big.bin'), 1_000_000);
    await mkdir(path.join(without, 'other'));
    const a = await sizeWalk(withLink);
    const b = await sizeWalk(without);
    expect(a.totalBytes).toBe(b.totalBytes);
    expect(a.totalBytes).toBeLessThan(1_500_000);
  });

  it('does not follow symlinked directories or files', async () => {
    const outside = await newDir('sym-outside');
    await put(path.join(outside, 'huge.bin'), 2_000_000);
    const root = await newDir('sym-root');
    await put(path.join(root, 'real.bin'), 10_000);
    await symlink(outside, path.join(root, 'linkdir'));
    await symlink(path.join(outside, 'huge.bin'), path.join(root, 'linkfile'));
    const res = await sizeWalk(root);
    expect(res.totalBytes).toBeLessThan(500_000);
    expect(res.breakdown.map((b) => b.path)).not.toContain('linkdir');
  });

  it('skips a .git directory but counts a linked-worktree .git file', async () => {
    const root = await newDir('gitdir');
    await put(path.join(root, '.git', 'objects', 'pack.bin'), 1_000_000);
    await put(path.join(root, 'a.txt'), 100);
    const withDir = await sizeWalk(root);
    expect(withDir.totalBytes).toBeLessThan(200_000);

    const wt = await newDir('gitfile');
    await writeFile(path.join(wt, '.git'), 'gitdir: /somewhere/.git/worktrees/wt\n');
    const res = await sizeWalk(wt);
    expect(res.totalBytes).toBe((await allocated(wt)) + (await allocated(path.join(wt, '.git'))));
    expect(res.totalBytes).toBeGreaterThan(await allocated(wt));
  });

  it('excludes a nested worktree root from the parent total', async () => {
    const root = await newDir('nested');
    await put(path.join(root, 'main.bin'), 20_000);
    const nested = path.join(root, '.claude', 'worktrees', 'wt1');
    await put(path.join(nested, 'big.bin'), 1_500_000);
    const all = await sizeWalk(root);
    const excluded = await sizeWalk(root, { excludeRoots: [nested] });
    expect(all.totalBytes).toBeGreaterThan(1_500_000);
    expect(excluded.totalBytes).toBeLessThan(all.totalBytes - 1_400_000);
    expect(excluded.breakdown.map((b) => b.path)).not.toContain('.claude/worktrees/wt1');
  });

  it('records allocated size of a root that is a regular file without descending', async () => {
    const dir = await newDir('rootfile');
    const file = path.join(dir, 'f.bin');
    await put(file, 50_000);
    const res = await sizeWalk(file);
    expect(res.totalBytes).toBe(await allocated(file));
    expect(res.breakdown).toEqual([]);
  });
});

describe('sizeWalk breakdown and build dirs', () => {
  it('keeps folders up to depth 8, biggest first', async () => {
    const root = await newDir('breakdown');
    for (let i = 0; i < 30; i += 1) {
      await put(path.join(root, `d${String(i).padStart(2, '0')}`, 'f.bin'), 5_000 + i * 1_000);
    }
    await put(
      path.join(root, 'deep', 'l2', 'l3', 'l4', 'l5', 'l6', 'l7', 'l8', 'l9', 'x.bin'),
      3_000_000,
    );
    const res = await sizeWalk(root);
    const paths = res.breakdown.map((b) => b.path);
    const sizes = res.breakdown.map((b) => b.sizeBytes);
    expect(sizes).toEqual([...sizes].sort((a, b) => b - a));
    for (const entry of res.breakdown) {
      expect(entry.path.split('/').length).toBeLessThanOrEqual(8);
    }
    expect(paths[0]).toBe('deep');
    expect(paths).toContain('deep/l2/l3/l4/l5/l6');
    expect(paths).toContain('deep/l2/l3/l4/l5/l6/l7/l8');
    expect(paths).not.toContain('deep/l2/l3/l4/l5/l6/l7/l8/l9');
  });

  it('drops tiny nested folders but keeps tiny depth-1 folders', async () => {
    const root = await newDir('minfrac');
    await put(path.join(root, 'big', 'big.bin'), 5_000_000);
    await put(path.join(root, 'big', 'tiny', 't.bin'), 10);
    await put(path.join(root, 'small', 's.bin'), 10);
    const paths = (await sizeWalk(root)).breakdown.map((b) => b.path);
    expect(paths).toContain('big');
    expect(paths).toContain('small');
    expect(paths).not.toContain('big/tiny');
  });

  it('caps at 400 entries and keeps every parent of a returned entry', async () => {
    const root = await newDir('cap');
    // Equal-size chains: each parent ties with its only child.
    for (let i = 0; i < 250; i += 1) {
      await put(path.join(root, `a${i}`, `b${i}`, 'f.bin'), 4_096);
    }
    const res = await sizeWalk(root);
    expect(res.breakdown).toHaveLength(BREAKDOWN_MAX_ENTRIES);
    const paths = new Set(res.breakdown.map((b) => b.path));
    for (const p of paths) {
      const parent = p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '';
      if (parent !== '') expect(paths.has(parent)).toBe(true);
    }
  });

  it('reports build dirs at the root and at workspace package roots only', async () => {
    const root = await newDir('builds');
    await put(path.join(root, 'node_modules', 'x', 'i.js'), 200_000);
    await put(path.join(root, 'dist', 'o.js'), 50_000);
    await put(path.join(root, 'packages', 'a', 'node_modules', 'y', 'i.js'), 300_000);
    await put(path.join(root, 'packages', 'a', 'src', 'dist', 'z.js'), 70_000);
    await put(path.join(root, 'src', 'node_modules', 'q.js'), 90_000);

    const rootOnly = await sizeWalk(root);
    expect(rootOnly.buildDirs.map((b) => b.path)).toEqual(['dist', 'node_modules']);

    const res = await sizeWalk(root, { buildDirRoots: ['', 'packages/a'] });
    expect(res.buildDirs.map((b) => [b.name, b.path])).toEqual([
      ['dist', 'dist'],
      ['node_modules', 'node_modules'],
      ['node_modules', 'packages/a/node_modules'],
    ]);
    const pkg = res.buildDirs.find((b) => b.path === 'packages/a/node_modules');
    expect(pkg?.sizeBytes).toBeGreaterThanOrEqual(300_000);
    expect(res.buildDirBytes).toBe(res.buildDirs.reduce((s, b) => s + b.sizeBytes, 0));
    expect(res.buildDirBytes).toBeLessThan(res.totalBytes);
  });
});

describe('sizeWalk abort and progress', () => {
  async function bigTree(): Promise<string> {
    const root = await newDir('big');
    for (let d = 0; d < 20; d += 1) {
      for (let f = 0; f < 25; f += 1) await put(path.join(root, `d${d}`, `f${f}.txt`), 10);
    }
    return root;
  }

  it('reports progress with a running byte count and a path', async () => {
    const root = await bigTree();
    const calls: Array<[number, string]> = [];
    const res = await sizeWalk(root, {
      progressIntervalMs: 0,
      onProgress: (bytes, p) => calls.push([bytes, p]),
    });
    expect(calls.length).toBeGreaterThan(10);
    expect(calls.at(-1)?.[0]).toBe(res.totalBytes);
    expect(calls.every(([, p]) => p.startsWith(root))).toBe(true);
    const bytes = calls.map(([b]) => b);
    expect(bytes).toEqual([...bytes].sort((a, b) => a - b));
  });

  it('resolves promptly with partial=true when aborted mid-walk', async () => {
    const root = await bigTree();
    const full = await sizeWalk(root);
    const ac = new AbortController();
    const res = await sizeWalk(root, {
      signal: ac.signal,
      progressIntervalMs: 0,
      onProgress: () => ac.abort(),
    });
    expect(res.partial).toBe(true);
    expect(res.totalBytes).toBeLessThan(full.totalBytes);
  });

  it('returns partial immediately when already aborted', async () => {
    const root = await bigTree();
    const ac = new AbortController();
    ac.abort();
    const res = await sizeWalk(root, { signal: ac.signal });
    expect(res.partial).toBe(true);
    expect(res.totalBytes).toBe(0);
  });
});

describe('sizeWalk denied paths', () => {
  it.skipIf(process.getuid?.() === 0)('records EACCES subdirectories and continues', async () => {
    const root = await newDir('eacces');
    await put(path.join(root, 'ok', 'a.bin'), 100_000);
    const locked = path.join(root, 'locked');
    await put(path.join(locked, 'secret.bin'), 100_000);
    await chmod(locked, 0o000);
    try {
      const res = await sizeWalk(root);
      expect(res.deniedPaths).toEqual([locked]);
      expect(res.partial).toBe(false);
      expect(res.breakdown.map((b) => b.path)).toContain('ok');
      expect(res.totalBytes).toBeGreaterThan(100_000);
    } finally {
      await chmod(locked, 0o755);
    }
  });

  it('records EPERM and continues with the remaining entries', async () => {
    const root = await newDir('eperm');
    await put(path.join(root, 'ok', 'a.bin'), 100_000);
    await put(path.join(root, 'blocked', 'b.bin'), 100_000);
    const blocked = path.join(root, 'blocked');
    const { readdir } = await import('node:fs/promises');
    const res = await sizeWalk(root, {
      fs: {
        readdir: async (p) => {
          if (p === blocked) throw Object.assign(new Error('nope'), { code: 'EPERM' });
          return readdir(p);
        },
      },
    });
    expect(res.deniedPaths).toEqual([blocked]);
    expect(res.partial).toBe(false);
    expect(res.totalBytes).toBeGreaterThan(100_000);
  });

  it('marks partial on an unexpected fs error', async () => {
    const root = await newDir('eio');
    await put(path.join(root, 'a.bin'), 1_000);
    const res = await sizeWalk(root, {
      fs: {
        lstat: async (p) => {
          if (p.endsWith('a.bin')) throw Object.assign(new Error('io'), { code: 'EIO' });
          return lstat(p, { bigint: true });
        },
      },
    });
    expect(res.partial).toBe(true);
    expect(res.deniedPaths).toEqual([]);
  });
});

describe('shared fs limiter', () => {
  it('uses one limiter across concurrent walks and never exceeds its limit', async () => {
    const a = await newDir('lim-a');
    const b = await newDir('lim-b');
    for (let d = 0; d < 10; d += 1) {
      for (let f = 0; f < 20; f += 1) {
        await put(path.join(a, `d${d}`, `f${f}`), 10);
        await put(path.join(b, `d${d}`, `f${f}`), 10);
      }
    }
    const solo = await sizeWalk(a);
    const limiter = new FsLimiter(3);
    const [ra, rb] = await Promise.all([sizeWalk(a, { limiter }), sizeWalk(b, { limiter })]);
    expect(ra.totalBytes).toBe(solo.totalBytes);
    expect(rb.totalBytes).toBe(solo.totalBytes);
    const stats = limiter.stats();
    expect(stats.peak).toBeLessThanOrEqual(3);
    expect(stats.peak).toBeGreaterThan(1);
    expect(stats.active).toBe(0);
    expect(stats.queued).toBe(0);
  });

  it('defaults to the process-wide fsLimiter', async () => {
    const root = await newDir('lim-default');
    await put(path.join(root, 'a'), 10);
    const spy = vi.spyOn(fsLimiter, 'run');
    try {
      await Promise.all([sizeWalk(root), sizeWalk(root)]);
      expect(spy.mock.calls.length).toBeGreaterThan(2);
      expect(fsLimiter.stats().peak).toBeLessThanOrEqual(fsLimiter.limit);
    } finally {
      spy.mockRestore();
    }
  });

  it('releases the slot when a task throws', async () => {
    const limiter = new FsLimiter(1);
    await expect(
      limiter.run(async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    await expect(limiter.run(async () => 7)).resolves.toBe(7);
    expect(limiter.stats().active).toBe(0);
  });
});
