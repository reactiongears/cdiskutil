// Generic real-git primitives for tests: temp repos, bare origins, linked worktrees,
// commits and cleanup. Git runs with an isolated config (no system or global config).
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const GIT_CANDIDATES = ['/opt/homebrew/bin/git', '/usr/local/bin/git', '/usr/bin/git'];

/** Absolute path of a git binary for tests. */
export function gitBinary(): string {
  const found = GIT_CANDIDATES.find((p) => existsSync(p));
  if (!found) throw new Error('git-fixture: no git binary found');
  return found;
}

function fixtureEnv(home: string): Record<string, string> {
  return {
    HOME: home,
    PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
    LANG: 'C',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: 'CDU Fixture',
    GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'CDU Fixture',
    GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
  };
}

export class GitFixture {
  private constructor(
    /** Realpath of the fixture's temp root; every repo lives under it. */
    readonly root: string,
    readonly gitPath: string,
  ) {}

  static async create(prefix = 'cdu-git-'): Promise<GitFixture> {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), prefix)));
    return new GitFixture(root, gitBinary());
  }

  /** Runs git in `cwd` and returns trimmed stdout. Throws on a non-zero exit. */
  git(cwd: string, args: readonly string[], env: Record<string, string> = {}): string {
    return execFileSync(this.gitPath, [...args], {
      cwd,
      env: { ...fixtureEnv(this.root), ...env },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  }

  /** Creates a non-bare repo with an initial commit on `branch`. Returns its path. */
  async repo(name: string, branch = 'main'): Promise<string> {
    const dir = path.join(this.root, name);
    await mkdir(dir, { recursive: true });
    this.git(dir, ['init', '-q', '-b', branch]);
    await this.commit(dir, 'initial', { 'README.md': `# ${name}\n` });
    return dir;
  }

  /** Creates a bare repo, adds it as `remote` of `repo` and pushes `branch`. Returns its path. */
  async bareOrigin(
    repo: string,
    name = 'origin.git',
    remote = 'origin',
    branch = 'main',
  ): Promise<string> {
    const dir = path.join(this.root, name);
    await mkdir(dir, { recursive: true });
    this.git(dir, ['init', '-q', '--bare', '-b', branch]);
    this.git(repo, ['remote', 'add', remote, dir]);
    this.git(repo, ['push', '-q', '-u', remote, branch]);
    this.git(repo, ['remote', 'set-head', remote, branch]);
    return dir;
  }

  /** Writes `files` (relative path -> content), stages everything and commits. Returns the sha. */
  async commit(repo: string, message: string, files: Record<string, string> = {}): Promise<string> {
    for (const [rel, content] of Object.entries(files)) {
      const file = path.join(repo, rel);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, content);
    }
    this.git(repo, ['add', '-A']);
    this.git(repo, ['commit', '-q', '--allow-empty', '-m', message]);
    return this.git(repo, ['rev-parse', 'HEAD']);
  }

  /**
   * Adds a linked worktree of `repo` at `<root>/<name>` on a new branch `branch`
   * (from `base`, default HEAD). Returns the worktree path.
   */
  addWorktree(repo: string, name: string, branch: string, base = 'HEAD'): string {
    const dir = path.join(this.root, name);
    this.git(repo, ['worktree', 'add', '-q', '-b', branch, dir, base]);
    return dir;
  }

  async cleanup(): Promise<void> {
    await rm(this.root, { recursive: true, force: true });
  }
}
