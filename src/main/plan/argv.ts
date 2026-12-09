// The single source of mutating command shapes (spec 5.2). Plans, the confirmation sheet and
// the executor all take their argv from here, and every builder produces exactly a shape that
// src/main/cleanup/run-mutating.ts (matchMutatingArgv) accepts:
//   git -C <commonDir> worktree remove [--force | --force --force] -- <path>
//   git -C <commonDir> branch -d -- <branch>
//   git -C <commonDir> worktree prune
//   docker --context <ctx> container rm -- <id>
//   docker --context <ctx> image rm -- <id>
//   docker --context <ctx> volume rm -- <name>
//   docker --context <ctx> builder prune --all --force
//   docker --context <ctx> image prune --force
// Builders throw ArgvBuildError instead of producing anything else. This module never runs a
// command (it cannot import run-mutating: cdu/import-boundaries).
import { isCleanAbsolutePath, DOCKER_CONTEXT_NAME_RE } from '@node/exec/command-policy';
import type { DockerItemKind, ReasonCode } from '@shared/contracts';
import { DOCKER_ACTION_IDS, DOCKER_ID_RE, DOCKER_VOLUME_NAME_RE } from '@shared/contracts/policy';

export class ArgvBuildError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ArgvBuildError';
  }
}

export type ForceCount = 0 | 1 | 2;
export type DockerActionId = (typeof DOCKER_ACTION_IDS)[number];

const MAX_REF_LENGTH = 1024;

function fail(reason: string): never {
  throw new ArgvBuildError(reason);
}

function checkRepoDir(commonDir: string): void {
  if (typeof commonDir !== 'string' || !isCleanAbsolutePath(commonDir) || commonDir === '/') {
    fail('git common dir must be a clean absolute path');
  }
}

function checkContext(context: string): void {
  if (typeof context !== 'string' || !DOCKER_CONTEXT_NAME_RE.test(context)) {
    fail('invalid docker context');
  }
}

/**
 * Same rule as run-mutating's isSafeBranchName (a subset of git check-ref-format that also
 * refuses anything readable as a flag). Duplicated because this module may not import the
 * mutation gate; the plan tests assert both agree on every built argv.
 */
export function isDeletableBranchName(name: string): boolean {
  if (typeof name !== 'string' || name.length === 0 || name.length > MAX_REF_LENGTH) return false;
  if (name.startsWith('-') || name === '@' || name === 'HEAD') return false;
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x20\x7f~^:?*[\\]/.test(name)) return false;
  if (name.includes('..') || name.includes('//') || name.includes('@{')) return false;
  if (name.endsWith('/') || name.endsWith('.') || name.endsWith('.lock')) return false;
  return name.split('/').every((part) => part.length > 0 && !part.startsWith('.'));
}

// ---------------------------------------------------------------------------------------
// git

export function gitWorktreeRemoveArgv(
  commonDir: string,
  worktreePath: string,
  force: ForceCount,
): string[] {
  checkRepoDir(commonDir);
  if (typeof worktreePath !== 'string' || !isCleanAbsolutePath(worktreePath)) {
    fail('worktree path must be a clean absolute path');
  }
  if (worktreePath === '/') fail('refusing to remove /');
  if (force !== 0 && force !== 1 && force !== 2) fail('force count must be 0, 1 or 2');
  const forces = Array.from({ length: force }, () => '--force');
  return ['git', '-C', commonDir, 'worktree', 'remove', ...forces, '--', worktreePath];
}

export function gitBranchDeleteArgv(commonDir: string, branch: string): string[] {
  checkRepoDir(commonDir);
  if (!isDeletableBranchName(branch)) fail('invalid branch name');
  return ['git', '-C', commonDir, 'branch', '-d', '--', branch];
}

export function gitWorktreePruneArgv(commonDir: string): string[] {
  checkRepoDir(commonDir);
  return ['git', '-C', commonDir, 'worktree', 'prune'];
}

/**
 * The --force count a removal needs when its override is granted: locked -> 2 (git refuses a
 * locked worktree below --force --force), dirty or an operation in progress -> 1, else 0.
 */
export function requiredForceCount(reasons: readonly ReasonCode[]): ForceCount {
  if (reasons.includes('locked')) return 2;
  if (reasons.includes('dirty') || reasons.includes('operation_in_progress')) return 1;
  return 0;
}

/**
 * The --force count at execute time. It comes only from a token-bound override: without one
 * the count is 0, whatever the plan's argv said.
 */
export function executionForceCount(
  reasons: readonly ReasonCode[],
  overridden: boolean,
): ForceCount {
  return overridden === true ? requiredForceCount(reasons) : 0;
}

/**
 * The command that removes one worktree. A missing or prunable worktree that is not locked
 * only needs its bookkeeping pruned; a locked one must go through `worktree remove` (prune
 * skips locked entries), which tolerates a missing directory.
 */
export function worktreeRemovalArgv(
  commonDir: string,
  worktreePath: string,
  reasons: readonly ReasonCode[],
  force: ForceCount,
): string[] {
  const gone = reasons.includes('missing') || reasons.includes('prunable');
  if (gone && !reasons.includes('locked')) return gitWorktreePruneArgv(commonDir);
  return gitWorktreeRemoveArgv(commonDir, worktreePath, force);
}

// ---------------------------------------------------------------------------------------
// docker

function dockerPrefix(context: string): string[] {
  checkContext(context);
  return ['docker', '--context', context];
}

export function dockerContainerRmArgv(context: string, id: string): string[] {
  if (typeof id !== 'string' || !DOCKER_ID_RE.test(id)) fail('container id fails DOCKER_ID_RE');
  return [...dockerPrefix(context), 'container', 'rm', '--', id];
}

export function dockerImageRmArgv(context: string, id: string): string[] {
  if (typeof id !== 'string' || !DOCKER_ID_RE.test(id)) fail('image id fails DOCKER_ID_RE');
  return [...dockerPrefix(context), 'image', 'rm', '--', id];
}

export function dockerVolumeRmArgv(context: string, name: string): string[] {
  if (typeof name !== 'string' || name.startsWith('-') || !DOCKER_VOLUME_NAME_RE.test(name)) {
    fail('invalid volume name');
  }
  return [...dockerPrefix(context), 'volume', 'rm', '--', name];
}

export function dockerBuilderPruneArgv(context: string): string[] {
  return [...dockerPrefix(context), 'builder', 'prune', '--all', '--force'];
}

export function dockerImagePruneArgv(context: string): string[] {
  return [...dockerPrefix(context), 'image', 'prune', '--force'];
}

export function dockerActionArgv(context: string, actionId: string): string[] {
  switch (actionId) {
    case 'builder-prune':
      return dockerBuilderPruneArgv(context);
    case 'image-prune':
      return dockerImagePruneArgv(context);
    default:
      return fail('unknown docker action');
  }
}

/** The removal command for one Docker item of any kind. */
export function dockerRemovalArgv(
  context: string,
  dockerKind: DockerItemKind,
  dockerId: string,
): string[] {
  switch (dockerKind) {
    case 'container':
      return dockerContainerRmArgv(context, dockerId);
    case 'image':
      return dockerImageRmArgv(context, dockerId);
    case 'volume':
      return dockerVolumeRmArgv(context, dockerId);
    case 'action':
      return dockerActionArgv(context, dockerId);
  }
}
