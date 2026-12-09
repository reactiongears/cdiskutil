// Read-command policy for git and docker (spec 4.1, 4.3).
//
// Pure: decides whether a caller-supplied argv may run as a read, and builds the hardened
// argv and env that every git / docker call uses. Mutating shapes are not allowed here;
// they live behind the permit gate in src/main/cleanup/run-mutating.ts.
import path from 'node:path';

export type ReadTool = 'git' | 'docker';

/** Thrown before anything is spawned when an argv or env is not allowed. */
export class CommandRejectedError extends Error {
  readonly code = 'VALIDATION_FAILED' as const;
  constructor(reason: string) {
    super(`command rejected: ${reason}`);
    this.name = 'CommandRejectedError';
  }
}

/** Minimal PATH for every git / helper call; never the user's shell PATH. */
export const MINIMAL_PATH = '/usr/bin:/bin:/usr/sbin:/sbin';

/** Prepended to every git argv, mutating or not. */
export const GIT_PREFIX_FLAGS: readonly string[] = Object.freeze([
  '--no-pager',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'core.pager=cat',
  '-c',
  'gpg.program=false',
]);

/** The only per-call env keys a git read may add (object redirection for merge-tree). */
export const GIT_EXTRA_ENV_KEYS: readonly string[] = Object.freeze([
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
]);

/**
 * The hardened git env. Built from nothing (never spreads process.env), so GIT_DIR,
 * GIT_WORK_TREE, GIT_CONFIG_* and friends from the parent can never leak in.
 * `extra` may add only GIT_EXTRA_ENV_KEYS, and the hardened keys always win.
 */
export function buildGitEnv(home: string, extra?: Record<string, string>): Record<string, string> {
  const hardened: Record<string, string> = {
    GIT_OPTIONAL_LOCKS: '0',
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1',
    PATH: MINIMAL_PATH,
    HOME: home,
    LANG: 'C',
  };
  const added: Record<string, string> = {};
  if (extra !== undefined) {
    for (const [key, value] of Object.entries(extra)) {
      if (!GIT_EXTRA_ENV_KEYS.includes(key)) {
        throw new CommandRejectedError(`env key ${key} is not allowed`);
      }
      if (typeof value !== 'string' || value.includes('\0')) {
        throw new CommandRejectedError(`env value for ${key} is invalid`);
      }
      for (const entry of value.split(':')) {
        if (!path.isAbsolute(entry)) {
          throw new CommandRejectedError(`env value for ${key} must be absolute paths`);
        }
      }
      added[key] = value;
    }
  }
  return { ...added, ...hardened };
}

/** The docker env: HOME only. DOCKER_HOST, DOCKER_CONTEXT and DOCKER_CONFIG are never set. */
export function buildDockerEnv(home: string): Record<string, string> {
  return { HOME: home };
}

// ---------------------------------------------------------------------------------------
// Flag rules

/**
 * Long options banned anywhere in a caller argv. A token is rejected when its option
 * name starts with one of these, or is an abbreviation of one (git accepts unambiguous
 * long-option prefixes, so `--out=x` can mean `--output=x`).
 */
const BANNED_LONG_PREFIXES = ['output', 'exec-path', 'exec', 'config-env', 'ext-diff', 'textconv'];
/** Banned by exact name (or abbreviation) only, so `--pretty` stays usable. */
const BANNED_LONG_EXACT = ['pre'];

function longName(token: string): string | null {
  if (!token.startsWith('--') || token === '--') return null;
  const eq = token.indexOf('=');
  return eq === -1 ? token.slice(2) : token.slice(2, eq);
}

function checkCommonFlags(argv: readonly string[]): void {
  for (const token of argv) {
    // -c (git config injection; docker --context shorthand) in any short-option form.
    if (/^-c/.test(token)) throw new CommandRejectedError(`flag ${token} is not allowed`);
    const name = longName(token);
    if (name === null || name.length === 0) continue;
    for (const banned of BANNED_LONG_PREFIXES) {
      if (name.startsWith(banned) || banned.startsWith(name)) {
        throw new CommandRejectedError(`flag --${name} is not allowed`);
      }
    }
    for (const banned of BANNED_LONG_EXACT) {
      if (banned.startsWith(name)) throw new CommandRejectedError(`flag --${name} is not allowed`);
    }
  }
}

function checkTokens(argv: readonly unknown[]): asserts argv is string[] {
  if (!Array.isArray(argv) || argv.length === 0) throw new CommandRejectedError('empty argv');
  for (const token of argv) {
    if (typeof token !== 'string') throw new CommandRejectedError('argv must be strings');
    if (token.includes('\0')) throw new CommandRejectedError('argv contains a NUL byte');
  }
}

/** Absolute, normalized, NUL-free path (no `..`, no `//`, no trailing slash except '/'). */
export function isCleanAbsolutePath(p: string): boolean {
  if (typeof p !== 'string' || p.length === 0 || p.includes('\0')) return false;
  if (!path.isAbsolute(p)) return false;
  return path.posix.normalize(p) === p && (p === '/' || !p.endsWith('/'));
}

// ---------------------------------------------------------------------------------------
// git

/** Subcommands a git read may run. */
const GIT_READ_SUBCOMMANDS = new Set([
  'rev-parse',
  'worktree',
  'status',
  'rev-list',
  'merge-base',
  'merge-tree',
  'for-each-ref',
  'symbolic-ref',
  'log',
  'ls-files',
]);

const SYMBOLIC_REF_READ_FLAGS = new Set(['-q', '--quiet', '--short', '--no-recurse', '--recurse']);

function checkSymbolicRefRead(rest: readonly string[]): void {
  let positionals = 0;
  for (const token of rest) {
    if (token.startsWith('-')) {
      if (!SYMBOLIC_REF_READ_FLAGS.has(token)) {
        throw new CommandRejectedError(`symbolic-ref flag ${token} is not allowed`);
      }
    } else {
      positionals += 1;
    }
  }
  // Read form: exactly one ref name. Two positionals is the write form.
  if (positionals !== 1) throw new CommandRejectedError('symbolic-ref write form is not allowed');
}

/**
 * Validates a git read argv (without the `git` token) and returns the argv to spawn,
 * prefixed with GIT_PREFIX_FLAGS (status also gets --ignore-submodules=all).
 */
export function buildGitReadArgv(argv: readonly unknown[]): string[] {
  checkTokens(argv);
  checkCommonFlags(argv);

  if (argv.length === 1 && argv[0] === '--version') return [...GIT_PREFIX_FLAGS, '--version'];

  // Global options: only `-C <clean absolute path>`, at most once.
  let i = 0;
  const globals: string[] = [];
  if (argv[0] === '-C') {
    const dir = argv[1];
    if (dir === undefined || !isCleanAbsolutePath(dir)) {
      throw new CommandRejectedError('-C needs a clean absolute path');
    }
    globals.push('-C', dir);
    i = 2;
  }
  const sub = argv[i];
  if (sub === undefined) throw new CommandRejectedError('missing git subcommand');
  if (!GIT_READ_SUBCOMMANDS.has(sub)) {
    throw new CommandRejectedError(`git ${sub} is not an allowed read`);
  }
  const rest = argv.slice(i + 1);

  switch (sub) {
    case 'worktree':
      if (rest[0] !== 'list') throw new CommandRejectedError('only `git worktree list` is allowed');
      break;
    case 'symbolic-ref':
      checkSymbolicRefRead(rest);
      break;
    case 'status':
      if (rest.some((t) => t.startsWith('--ignore-submodules'))) {
        throw new CommandRejectedError('status --ignore-submodules is fixed by policy');
      }
      return [...GIT_PREFIX_FLAGS, ...globals, 'status', '--ignore-submodules=all', ...rest];
    default:
      break;
  }
  return [...GIT_PREFIX_FLAGS, ...globals, sub, ...rest];
}

// ---------------------------------------------------------------------------------------
// docker

const DOCKER_READ_SINGLE = new Set(['version', 'info', 'ps', 'inspect']);
const DOCKER_READ_PAIRS = new Set(['context inspect', 'system df', 'volume ls', 'image ls']);

/** Docker context names that cannot be read as a flag. */
export const DOCKER_CONTEXT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.+-]*$/;

/**
 * Validates a docker read argv (without the `docker` token) and returns it unchanged.
 * `--context` may appear only with a value equal to `pinnedContext`.
 */
export function buildDockerReadArgv(argv: readonly unknown[], pinnedContext?: string): string[] {
  checkTokens(argv);
  checkCommonFlags(argv);

  for (let k = 0; k < argv.length; k++) {
    const token = argv[k] as string;
    if (/^-H/.test(token)) throw new CommandRejectedError(`flag ${token} is not allowed`);
    const name = longName(token);
    if (name === null) continue;
    if ('host'.startsWith(name) || name.startsWith('host') || name.startsWith('config')) {
      throw new CommandRejectedError(`flag --${name} is not allowed`);
    }
    if (name === 'context') {
      const value = token.includes('=') ? token.slice(token.indexOf('=') + 1) : argv[k + 1];
      if (pinnedContext === undefined || value !== pinnedContext) {
        throw new CommandRejectedError('--context must equal the pinned context');
      }
    }
  }

  if (argv.length === 1 && argv[0] === '--version') return ['--version'];

  // Global options: only `--context <pinned>` / `--context=<pinned>`.
  let i = 0;
  if (argv[0] === '--context') i = 2;
  else if (typeof argv[0] === 'string' && argv[0].startsWith('--context=')) i = 1;

  const first = argv[i];
  if (first === undefined) throw new CommandRejectedError('missing docker subcommand');
  if (first.startsWith('-'))
    throw new CommandRejectedError(`docker global flag ${first} is not allowed`);
  if (DOCKER_READ_SINGLE.has(first)) return [...argv];
  const second = argv[i + 1];
  if (second !== undefined && DOCKER_READ_PAIRS.has(`${first} ${second}`)) return [...argv];
  throw new CommandRejectedError(
    `docker ${first}${second ? ` ${second}` : ''} is not an allowed read`,
  );
}
