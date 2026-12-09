// runMutating: the single code path that can spawn a deleting command (spec 5.2).
//
// It asserts the execution permit first, then accepts only these exact argv shapes
// (token for token; nothing extra, nothing missing):
//   git -C <abs> worktree remove [--force | --force --force] -- <abs path>
//   git -C <abs> branch -d -- <branch>
//   git -C <abs> worktree prune
//   docker --context <ctx> container rm -- <id matching DOCKER_ID_RE>
//   docker --context <ctx> image rm -- <id matching DOCKER_ID_RE>
//   docker --context <ctx> volume rm -- <name matching DOCKER_VOLUME_NAME_RE>
//   docker --context <ctx> builder prune --all --force
//   docker --context <ctx> image prune --force
// Only src/main/cleanup/** may import this module (cdu/import-boundaries).
import { homedir } from 'node:os';
import path from 'node:path';
import { DOCKER_ID_RE, DOCKER_VOLUME_NAME_RE } from '@shared/contracts/policy';
import {
  buildDockerEnv,
  buildGitEnv,
  CommandRejectedError,
  DOCKER_CONTEXT_NAME_RE,
  GIT_PREFIX_FLAGS,
  isCleanAbsolutePath,
} from '@node/exec/command-policy';
import { DOCKER_MAX_BUFFER, execFileHardened, type CommandResult } from '@node/exec/exec-core';
import { assertPermit, type ExecutionPermit } from './execution-permit';

export const DEFAULT_MUTATING_TIMEOUT_MS = 10 * 60 * 1000;

export interface RunMutatingOptions {
  /** Absolute path of the git or docker binary; its basename must equal argv[0]. */
  binaryPath: string;
  /** docker only: the context the plan was built against; `--context` must equal it. */
  pinnedContext?: string;
  timeoutMs?: number;
}

export type MutatingShape =
  | 'git-worktree-remove'
  | 'git-branch-delete'
  | 'git-worktree-prune'
  | 'docker-container-rm'
  | 'docker-image-rm'
  | 'docker-volume-rm'
  | 'docker-builder-prune'
  | 'docker-image-prune';

const MAX_REF_LENGTH = 1024;

/** A subset of git check-ref-format that also refuses anything readable as a flag. */
export function isSafeBranchName(name: string): boolean {
  if (typeof name !== 'string' || name.length === 0 || name.length > MAX_REF_LENGTH) return false;
  if (name.startsWith('-') || name === '@' || name === 'HEAD') return false;
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x20\x7f~^:?*[\\]/.test(name)) return false;
  if (name.includes('..') || name.includes('//') || name.includes('@{')) return false;
  if (name.endsWith('/') || name.endsWith('.') || name.endsWith('.lock')) return false;
  return name.split('/').every((part) => part.length > 0 && !part.startsWith('.'));
}

function reject(reason: string): never {
  throw new CommandRejectedError(`mutating argv rejected: ${reason}`);
}

function eq(argv: readonly string[], expected: readonly string[], from: number): boolean {
  if (argv.length - from !== expected.length) return false;
  return expected.every((token, k) => argv[from + k] === token);
}

function matchGit(argv: readonly string[]): MutatingShape {
  // git -C <abs> ...
  if (argv[1] !== '-C') reject('git argv must start with -C <abs>');
  const repo = argv[2];
  if (repo === undefined || !isCleanAbsolutePath(repo) || repo === '/') {
    reject('-C needs a clean absolute repo path');
  }
  const sub = argv.slice(3);

  if (eq(argv, ['worktree', 'prune'], 3)) return 'git-worktree-prune';

  if (sub[0] === 'worktree' && sub[1] === 'remove') {
    const target = argv[argv.length - 1];
    const forces = argv.slice(5, argv.length - 2);
    const sep = argv[argv.length - 2];
    if (sep !== '--') reject('worktree remove needs -- before the path');
    if (!(forces.length <= 2 && forces.every((t) => t === '--force'))) {
      reject('worktree remove accepts only --force or --force --force');
    }
    if (target === undefined || !isCleanAbsolutePath(target) || target === '/') {
      reject('worktree remove needs a clean absolute path');
    }
    return 'git-worktree-remove';
  }

  if (sub[0] === 'branch') {
    if (sub.length !== 4 || sub[1] !== '-d' || sub[2] !== '--') {
      reject('only `branch -d -- <branch>` is allowed');
    }
    if (!isSafeBranchName(sub[3] as string)) reject('invalid branch name');
    return 'git-branch-delete';
  }

  return reject('not an allowed git mutation');
}

function matchDocker(argv: readonly string[], pinnedContext: string | undefined): MutatingShape {
  if (argv[1] !== '--context') reject('docker argv must start with --context <ctx>');
  const ctx = argv[2];
  if (ctx === undefined || !DOCKER_CONTEXT_NAME_RE.test(ctx)) reject('invalid docker context');
  if (pinnedContext === undefined || ctx !== pinnedContext) {
    reject('--context must equal the pinned context');
  }

  if (eq(argv, ['builder', 'prune', '--all', '--force'], 3)) return 'docker-builder-prune';
  if (eq(argv, ['image', 'prune', '--force'], 3)) return 'docker-image-prune';

  const [kind, verb, sep, target] = argv.slice(3);
  if (argv.length !== 7 || verb !== 'rm' || sep !== '--' || target === undefined) {
    reject('only `<container|image|volume> rm -- <id>` is allowed');
  }
  switch (kind) {
    case 'container':
      if (!DOCKER_ID_RE.test(target)) reject('container id fails DOCKER_ID_RE');
      return 'docker-container-rm';
    case 'image':
      if (!DOCKER_ID_RE.test(target)) reject('image id fails DOCKER_ID_RE');
      return 'docker-image-rm';
    case 'volume':
      if (target.startsWith('-') || !DOCKER_VOLUME_NAME_RE.test(target)) {
        reject('invalid volume name');
      }
      return 'docker-volume-rm';
    default:
      return reject('not an allowed docker mutation');
  }
}

/** Classifies `argv` as one of the spec 5.2 shapes, or throws CommandRejectedError. */
export function matchMutatingArgv(argv: readonly unknown[], pinnedContext?: string): MutatingShape {
  if (!Array.isArray(argv) || argv.length === 0) reject('empty argv');
  for (const token of argv) {
    if (typeof token !== 'string' || token.includes('\0')) reject('argv must be NUL-free strings');
  }
  const strings = argv as string[];
  if (strings[0] === 'git') return matchGit(strings);
  if (strings[0] === 'docker') return matchDocker(strings, pinnedContext);
  return reject('argv must start with git or docker');
}

/**
 * Runs one mutating command. Throws before spawning when the permit is missing, revoked
 * or forged, or when the argv is not an exact spec 5.2 shape. Resolves for any exit
 * status; the executor classifies failed / partial / already_gone.
 */
export async function runMutating(
  permit: ExecutionPermit,
  argv: readonly string[],
  opts: RunMutatingOptions,
): Promise<CommandResult & { shape: MutatingShape }> {
  assertPermit(permit);
  const shape = matchMutatingArgv(argv, opts.pinnedContext);
  const tool = argv[0] as 'git' | 'docker';
  const binary = opts.binaryPath;
  if (
    typeof binary !== 'string' ||
    !path.isAbsolute(binary) ||
    binary.includes('\0') ||
    path.basename(binary) !== tool
  ) {
    reject(`binary for ${tool} must be an absolute path to ${tool}`);
  }

  const home = homedir();
  const toolArgv = argv.slice(1);
  const finalArgv = tool === 'git' ? [...GIT_PREFIX_FLAGS, ...toolArgv] : [...toolArgv];
  const env = tool === 'git' ? buildGitEnv(home) : buildDockerEnv(home);

  const result = await execFileHardened(binary, finalArgv, {
    env,
    cwd: home,
    timeoutMs: opts.timeoutMs ?? DEFAULT_MUTATING_TIMEOUT_MS,
    maxBuffer: DOCKER_MAX_BUFFER,
    // Re-checked after any wait for a git slot, so a permit revoked while queued never spawns.
    preSpawn: () => assertPermit(permit),
  });
  return { ...result, shape };
}
