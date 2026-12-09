import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GitFixture } from '../../../../tests/fixtures/git-fixture';
import { runRead } from '../../exec/run-command';
import {
  listBuildDirCandidates,
  listWorkspacePackageRoots,
  parseWorkspaceEntry,
  type GitReadFn,
} from '../build-dir-candidates';

let fx: GitFixture;

beforeAll(async () => {
  fx = await GitFixture.create('cdu-bdc-');
});

afterAll(async () => {
  await fx.cleanup();
});

function realGit(): GitReadFn {
  return (argv) => runRead('git', argv, { binaryPath: fx.gitPath });
}

async function put(file: string, content = 'x'): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content);
}

describe('parseWorkspaceEntry', () => {
  it('accepts explicit dirs and dir/* globs', () => {
    expect(parseWorkspaceEntry('packages/a')).toEqual({ dir: 'packages/a', glob: false });
    expect(parseWorkspaceEntry('./packages/a/')).toEqual({ dir: 'packages/a', glob: false });
    expect(parseWorkspaceEntry('packages/*')).toEqual({ dir: 'packages', glob: true });
  });

  it.each([
    '../evil',
    'a/../b',
    '/abs/path',
    '~/x',
    'C:\\x',
    'apps/**',
    '**',
    '*',
    '!packages/a',
    'packages/{a,b}',
    'packages/a?',
    'packages/[ab]',
    ':(top)x',
    'a/node_modules',
    '.git',
    '',
    '.',
  ])('rejects %j', (entry) => {
    expect(parseWorkspaceEntry(entry)).toBeNull();
  });

  it('rejects non-strings', () => {
    expect(parseWorkspaceEntry(42)).toBeNull();
    expect(parseWorkspaceEntry(null)).toBeNull();
  });
});

describe('listWorkspacePackageRoots', () => {
  it('reads the array form and the {packages} form', async () => {
    const repo = await fx.repo('ws-forms');
    await put(path.join(repo, 'packages/a/package.json'), '{}');
    await put(path.join(repo, 'packages/b/package.json'), '{}');
    await put(path.join(repo, 'tools/t/x'), '');
    await writeFile(
      path.join(repo, 'package.json'),
      JSON.stringify({ workspaces: ['packages/*', 'tools/t'] }),
    );
    expect(await listWorkspacePackageRoots(repo)).toEqual(['packages/a', 'packages/b', 'tools/t']);

    await writeFile(
      path.join(repo, 'package.json'),
      JSON.stringify({ workspaces: { packages: ['packages/a'] } }),
    );
    expect(await listWorkspacePackageRoots(repo)).toEqual(['packages/a']);
  });

  it('ignores missing or malformed package.json and unsafe entries', async () => {
    const repo = await fx.repo('ws-bad');
    expect(await listWorkspacePackageRoots(repo)).toEqual([]);
    await writeFile(path.join(repo, 'package.json'), '{ not json');
    expect(await listWorkspacePackageRoots(repo)).toEqual([]);
    await mkdir(path.join(repo, 'apps/web'), { recursive: true });
    await mkdir(path.join(fx.root, 'evil'), { recursive: true });
    await writeFile(
      path.join(repo, 'package.json'),
      JSON.stringify({
        workspaces: ['../evil', fx.root, 'apps/**', 'apps/web/../web', 'apps/web'],
      }),
    );
    expect(await listWorkspacePackageRoots(repo)).toEqual(['apps/web']);
  });

  it('skips symlinked package dirs', async () => {
    const repo = await fx.repo('ws-symlink');
    await mkdir(path.join(repo, 'packages/real'), { recursive: true });
    await mkdir(path.join(fx.root, 'elsewhere'), { recursive: true });
    await symlink(path.join(fx.root, 'elsewhere'), path.join(repo, 'packages/linked'));
    await writeFile(
      path.join(repo, 'package.json'),
      JSON.stringify({ workspaces: ['packages/*'] }),
    );
    expect(await listWorkspacePackageRoots(repo)).toEqual(['packages/real']);
  });
});

describe('listBuildDirCandidates (real git)', () => {
  it('qualifies ignored/empty build dirs and rejects tracked or untracked work', async () => {
    const repo = await fx.repo('real');
    await fx.commit(repo, 'ignore', {
      '.gitignore': 'node_modules\ncoverage\n.next\n',
      'package.json': JSON.stringify({ workspaces: ['packages/*', '../evil', 'apps/**'] }),
      'dist/tracked.js': 'tracked\n',
      'packages/a/package.json': '{}',
      'packages/b/package.json': '{}',
      'packages/b/dist/tracked.js': 'tracked\n',
    });
    await put(path.join(repo, 'node_modules/x/i.js'));
    await put(path.join(repo, 'coverage/lcov.info'));
    await mkdir(path.join(repo, '.next'), { recursive: true });
    await put(path.join(repo, 'build/untracked-work.txt'), 'important');
    await put(path.join(repo, 'packages/a/node_modules/y/i.js'));
    await put(path.join(repo, 'packages/a/build/out.js'), 'untracked non-ignored');
    await put(path.join(repo, 'packages/b/node_modules/z/i.js'));
    await put(path.join(repo, 'src/node_modules/nested.js')); // not a root or package root
    await put(path.join(fx.root, 'evil/node_modules/e.js'));

    const result = await listBuildDirCandidates(repo, { runRead: realGit() });
    expect(result.map((c) => c.path)).toEqual([
      '.next',
      'coverage',
      'node_modules',
      'packages/a/node_modules',
      'packages/b/node_modules',
    ]);
    expect(result.find((c) => c.path === 'packages/a/node_modules')?.name).toBe('node_modules');
  });

  it('does not qualify a build dir that is a symlink', async () => {
    const repo = await fx.repo('real-symlink');
    await fx.commit(repo, 'ignore', { '.gitignore': 'node_modules\n' });
    await put(path.join(fx.root, 'shared-nm/x.js'));
    await symlink(path.join(fx.root, 'shared-nm'), path.join(repo, 'node_modules'));
    expect(await listBuildDirCandidates(repo, { runRead: realGit() })).toEqual([]);
  });

  it('returns nothing when the root does not exist', async () => {
    expect(
      await listBuildDirCandidates(path.join(fx.root, 'nope'), { runRead: realGit() }),
    ).toEqual([]);
  });
});

describe('listBuildDirCandidates (git runner contract)', () => {
  it('issues both ls-files checks per candidate, scoped with -C and --', async () => {
    const repo = await fx.repo('contract');
    await mkdir(path.join(repo, 'dist'), { recursive: true });
    const calls: string[][] = [];
    const result = await listBuildDirCandidates(repo, {
      runRead: async (argv) => {
        calls.push([...argv]);
        return { exitCode: 0, stdout: '' };
      },
    });
    expect(result).toEqual([{ name: 'dist', path: 'dist' }]);
    expect(calls).toHaveLength(2);
    for (const argv of calls) {
      expect(argv.slice(0, 3)).toEqual(['-C', repo, 'ls-files']);
      expect(argv.slice(-2)).toEqual(['--', 'dist']);
    }
    expect(calls.some((a) => a.includes('--others') && a.includes('--exclude-standard'))).toBe(
      true,
    );
    expect(calls.some((a) => !a.includes('--others'))).toBe(true);
  });

  it.each([
    [
      'tracked output',
      (a: readonly string[]) => ({
        exitCode: 0,
        stdout: a.includes('--others') ? '' : 'dist/a.js\0',
      }),
    ],
    [
      'untracked output',
      (a: readonly string[]) => ({
        exitCode: 0,
        stdout: a.includes('--others') ? 'dist/n.js\0' : '',
      }),
    ],
    ['non-zero exit', () => ({ exitCode: 128, stdout: '' })],
    ['null exit (timeout)', () => ({ exitCode: null, stdout: '' })],
  ])('fails closed on %s', async (_label, respond) => {
    const repo = await fx.repo(`closed-${_label.replace(/\W/g, '')}`);
    await mkdir(path.join(repo, 'dist'), { recursive: true });
    const result = await listBuildDirCandidates(repo, {
      runRead: async (argv) => respond(argv),
    });
    expect(result).toEqual([]);
  });

  it('fails closed when the runner throws', async () => {
    const repo = await fx.repo('closed-throw');
    await mkdir(path.join(repo, 'dist'), { recursive: true });
    const result = await listBuildDirCandidates(repo, {
      runRead: async () => {
        throw new Error('spawn failed');
      },
    });
    expect(result).toEqual([]);
  });
});
