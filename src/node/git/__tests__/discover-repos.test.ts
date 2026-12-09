import { chmod, mkdir, mkdtemp, realpath, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GitFixture } from '../../../../tests/fixtures/git-fixture';
import { runRead } from '../../exec/run-command';
import { MAX_JSONL_READ_BYTES, readClaudeProjectCwds } from '../claude-projects';
import { discoverRepos } from '../discover-repos';

const hoisted = vi.hoisted(() => ({
  eperm: new Set<string>(),
  onReaddir: null as null | (() => void),
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const readdir = ((dir: string, ...rest: unknown[]) => {
    hoisted.onReaddir?.();
    if (hoisted.eperm.has(String(dir))) {
      return Promise.reject(
        Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' }),
      );
    }
    return (actual.readdir as (...a: unknown[]) => unknown)(dir, ...rest);
  }) as typeof actual.readdir;
  return { ...actual, readdir };
});

vi.mock('../../exec/run-command', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../exec/run-command')>();
  return { ...actual, runRead: vi.fn(actual.runRead) };
});

const runReadSpy = vi.mocked(runRead);

let fx: GitFixture;
let home: string;
const restore: string[] = [];

beforeEach(async () => {
  fx = await GitFixture.create('cdu-discover-');
  home = await realpath(await mkdtemp(path.join(tmpdir(), 'cdu-home-')));
  runReadSpy.mockClear();
  hoisted.eperm.clear();
  hoisted.onReaddir = null;
});

afterEach(async () => {
  for (const dir of restore.splice(0)) await chmod(dir, 0o755).catch(() => undefined);
  await fx.cleanup();
  await rm(home, { recursive: true, force: true });
});

async function writeSession(
  project: string,
  name: string,
  content: string,
  ageSeconds = 0,
): Promise<string> {
  const dir = path.join(home, '.claude', 'projects', project);
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, name);
  await writeFile(file, content);
  const when = new Date(Date.now() - ageSeconds * 1000);
  await utimes(file, when, when);
  return file;
}

const line = (cwd: string): string => `${JSON.stringify({ type: 'user', cwd })}\n`;

describe('readClaudeProjectCwds', () => {
  it('reads the first parseable line with a string cwd and ignores directory names', async () => {
    await writeSession(
      '-Users-someone-not-decoded',
      'a.jsonl',
      `not json\n{"x":1}\n{"cwd":42}\n${line('/real/place')}`,
    );
    const res = await readClaudeProjectCwds({ home });
    expect(res.cwds).toEqual(['/real/place']);
  });

  it('skips relative cwds and returns nothing for a missing projects dir', async () => {
    await writeSession('p', 'a.jsonl', line('relative/dir'));
    expect((await readClaudeProjectCwds({ home })).cwds).toEqual([]);
    expect((await readClaudeProjectCwds({ home: path.join(home, 'nope') })).cwds).toEqual([]);
  });

  it('reads only the 3 newest jsonl files per project dir', async () => {
    // Newest three carry no cwd; the two older ones do and must never be read.
    await writeSession('p', 'n1.jsonl', '{"a":1}\n', 1);
    await writeSession('p', 'n2.jsonl', '{"a":1}\n', 2);
    await writeSession('p', 'n3.jsonl', '{"a":1}\n', 3);
    await writeSession('p', 'old1.jsonl', line('/old/one'), 100);
    await writeSession('p', 'old2.jsonl', line('/old/two'), 200);
    // Here the third newest carries the cwd, so it is found.
    await writeSession('q', 'n1.jsonl', '{"a":1}\n', 1);
    await writeSession('q', 'n2.jsonl', '{"a":1}\n', 2);
    await writeSession('q', 'n3.jsonl', line('/third/newest'), 3);
    await writeSession('q', 'old.jsonl', line('/too/old'), 100);
    const res = await readClaudeProjectCwds({ home });
    expect(res.cwds).toEqual(['/third/newest']);
  });

  it('stops at the first file that yields a cwd', async () => {
    await writeSession('p', 'new.jsonl', line('/newest'), 1);
    await writeSession('p', 'older.jsonl', line('/older'), 50);
    expect((await readClaudeProjectCwds({ home })).cwds).toEqual(['/newest']);
  });

  it('reads at most the first 64 KB of a file', async () => {
    const filler = `${JSON.stringify({ pad: 'x'.repeat(MAX_JSONL_READ_BYTES) })}\n`;
    await writeSession('p', 'big.jsonl', filler + line('/beyond/the/window'));
    expect((await readClaudeProjectCwds({ home })).cwds).toEqual([]);
  });

  it('lists an unreadable project dir in deniedPaths and keeps going', async () => {
    await writeSession('a-locked', 'a.jsonl', line('/locked'));
    await writeSession('b-open', 'a.jsonl', line('/open'));
    const locked = path.join(home, '.claude', 'projects', 'a-locked');
    restore.push(locked);
    await chmod(locked, 0o000);
    const res = await readClaudeProjectCwds({ home });
    expect(res.cwds).toEqual(['/open']);
    expect(res.deniedPaths).toEqual([locked]);
  });
});

describe('discoverRepos', () => {
  it('finds repos from a fake ~/.claude/projects, skipping malformed lines and missing cwds', async () => {
    const repoA = await fx.repo('repo-a');
    const repoB = await fx.repo('repo-b');
    await writeSession('pa', 's.jsonl', `garbage\n${line(repoA)}`);
    await writeSession('pb', 's.jsonl', `{"broken\n${line(repoB)}`);
    await writeSession('pgone', 's.jsonl', line(path.join(fx.root, 'deleted-repo')));
    await writeSession('pplain', 's.jsonl', line(await realpath(home))); // exists, not a repo

    const res = await discoverRepos({ gitPath: fx.gitPath, home });
    expect(res.aborted).toBe(false);
    expect(res.repos.map((r) => r.commonDir).sort()).toEqual(
      [path.join(repoA, '.git'), path.join(repoB, '.git')].sort(),
    );
    // The nonexistent cwd never reached git.
    const cwds = runReadSpy.mock.calls.map((c) => c[2].cwd);
    expect(cwds).not.toContain(path.join(fx.root, 'deleted-repo'));
  });

  it('dedupes two worktrees of one repo by realpathed common dir', async () => {
    const repo = await fx.repo('main-repo');
    const wt = fx.addWorktree(repo, 'wt-one', 'feat/one');
    await writeSession('p1', 's.jsonl', line(repo));
    await writeSession('p2', 's.jsonl', line(wt));
    const res = await discoverRepos({ gitPath: fx.gitPath, home });
    expect(res.repos).toHaveLength(1);
    expect(res.repos[0]?.commonDir).toBe(path.join(repo, '.git'));
    expect(res.repos[0]?.paths.sort()).toEqual([repo, wt].sort());
  });

  it('runs one rev-parse for duplicate cwds across sources', async () => {
    const repo = await fx.repo('dup');
    await writeSession('p1', 's.jsonl', line(repo));
    await writeSession('p2', 's.jsonl', line(repo));
    const res = await discoverRepos({
      gitPath: fx.gitPath,
      home,
      devRoots: [fx.root],
      addedPaths: [repo, `${repo}/`],
    });
    expect(res.repos).toHaveLength(1);
    expect(runReadSpy).toHaveBeenCalledTimes(1);
  });

  it('dedupes through a symlinked cwd by realpathing the common dir', async () => {
    const repo = await fx.repo('real');
    const link = path.join(fx.root, 'link-to-real');
    await symlink(repo, link);
    const res = await discoverRepos({ gitPath: fx.gitPath, home, addedPaths: [repo, link] });
    expect(res.repos).toHaveLength(1);
    expect(res.repos[0]?.paths).toHaveLength(2);
  });

  it('stops at max depth and never descends into node_modules or hidden dirs', async () => {
    const dev = path.join(fx.root, 'dev');
    const make = async (rel: string): Promise<string> => {
      const dir = path.join(dev, rel);
      await mkdir(dir, { recursive: true });
      fx.git(dir, ['init', '-q']);
      return dir;
    };
    const shallow = await make('a/b/repo-depth2');
    const atLimit = await make('a/b/c/d');
    await make('a/b/c/d/e/too-deep');
    await make('a/node_modules/pkg');
    await make('.hidden/repo');
    await make('a/.cache/repo');
    const outside = await fx.repo('outside');
    await symlink(outside, path.join(dev, 'linked-repo'));

    const res = await discoverRepos({ gitPath: fx.gitPath, home, devRoots: [dev], maxDepth: 4 });
    expect(res.repos.map((r) => r.commonDir).sort()).toEqual(
      [path.join(shallow, '.git'), path.join(atLimit, '.git')].sort(),
    );

    const narrow = await discoverRepos({ gitPath: fx.gitPath, home, devRoots: [dev], maxDepth: 2 });
    expect(narrow.repos.map((r) => r.commonDir)).toEqual([]);
  });

  it('lists EACCES and EPERM dirs in deniedPaths and keeps searching', async () => {
    const dev = path.join(fx.root, 'dev');
    const eacces = path.join(dev, 'a-locked');
    const eperm = path.join(dev, 'b-protected');
    const okDir = path.join(dev, 'c-ok', 'repo');
    await mkdir(eacces, { recursive: true });
    await mkdir(eperm, { recursive: true });
    await mkdir(okDir, { recursive: true });
    fx.git(okDir, ['init', '-q']);
    restore.push(eacces);
    await chmod(eacces, 0o000);
    hoisted.eperm.add(eperm);

    const res = await discoverRepos({ gitPath: fx.gitPath, home, devRoots: [dev] });
    expect(res.deniedPaths).toEqual([eacces, eperm].sort());
    expect(res.repos.map((r) => r.commonDir)).toEqual([path.join(okDir, '.git')]);
  });

  it('returns promptly with no work when already aborted', async () => {
    const repo = await fx.repo('r');
    const ctrl = new AbortController();
    ctrl.abort();
    const res = await discoverRepos({
      gitPath: fx.gitPath,
      home,
      addedPaths: [repo],
      signal: ctrl.signal,
    });
    expect(res).toEqual({ repos: [], deniedPaths: [], aborted: true });
    expect(runReadSpy).not.toHaveBeenCalled();
  });

  it('stops the directory walk when aborted mid-search', async () => {
    const dev = path.join(fx.root, 'dev');
    for (const n of ['a', 'b', 'c', 'd'])
      await mkdir(path.join(dev, n, 'sub'), { recursive: true });
    const ctrl = new AbortController();
    let reads = 0;
    hoisted.onReaddir = () => {
      reads += 1;
      if (reads === 2) ctrl.abort();
    };
    const res = await discoverRepos({
      gitPath: fx.gitPath,
      home,
      devRoots: [dev],
      signal: ctrl.signal,
    });
    expect(res.aborted).toBe(true);
    expect(reads).toBeLessThan(5);
    expect(runReadSpy).not.toHaveBeenCalled();
  });

  it('stops issuing rev-parse calls once aborted during resolution', async () => {
    const repos: string[] = [];
    for (let i = 0; i < 20; i++) repos.push(await fx.repo(`r${i}`));
    const ctrl = new AbortController();
    runReadSpy.mockImplementation(async () => {
      ctrl.abort();
      throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    });
    const res = await discoverRepos({
      gitPath: fx.gitPath,
      home,
      addedPaths: repos,
      signal: ctrl.signal,
    });
    expect(res.aborted).toBe(true);
    expect(runReadSpy.mock.calls.length).toBeLessThanOrEqual(8);
    runReadSpy.mockReset();
    const actual =
      await vi.importActual<typeof import('../../exec/run-command')>('../../exec/run-command');
    runReadSpy.mockImplementation(actual.runRead);
  });
});
