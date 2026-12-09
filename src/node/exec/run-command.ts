// runRead: the read-only command runner for git and docker (spec 4.1, 4.3).
// Rejects before spawning when the argv is not on the read allowlist (command-policy.ts).
import { homedir } from 'node:os';
import path from 'node:path';
import {
  buildDockerEnv,
  buildDockerReadArgv,
  buildGitEnv,
  buildGitReadArgv,
  CommandRejectedError,
  type ReadTool,
} from './command-policy';
import {
  DEFAULT_MAX_BUFFER,
  DOCKER_MAX_BUFFER,
  execFileHardened,
  type CommandResult,
} from './exec-core';

export type { CommandResult } from './exec-core';
export type { ReadTool } from './command-policy';
export { CommandRejectedError } from './command-policy';

export const DEFAULT_READ_TIMEOUT_MS = 30_000;

export interface RunReadOptions {
  /** Absolute path of the tool binary (from ToolLocator); its basename must equal the tool. */
  binaryPath: string;
  timeoutMs?: number;
  maxBuffer?: number;
  signal?: AbortSignal;
  /** Absolute working directory; defaults to the home directory. */
  cwd?: string;
  /** git only: may add GIT_OBJECT_DIRECTORY / GIT_ALTERNATE_OBJECT_DIRECTORIES. */
  env?: Record<string, string>;
  /** docker only: the only value `--context` may take. */
  pinnedContext?: string;
}

/** Throws CommandRejectedError when the tool binary is not an absolute path to that tool. */
export function assertToolBinary(tool: ReadTool, binaryPath: string): void {
  if (
    typeof binaryPath !== 'string' ||
    !path.isAbsolute(binaryPath) ||
    binaryPath.includes('\0') ||
    path.basename(binaryPath) !== tool
  ) {
    throw new CommandRejectedError(`binary for ${tool} must be an absolute path to ${tool}`);
  }
}

/**
 * Runs an allowlisted read. Resolves for any exit status (merge-base --is-ancestor and
 * merge-tree exit 1 in normal use); never throws on a non-zero exit.
 */
export async function runRead(
  tool: ReadTool,
  argv: readonly string[],
  opts: RunReadOptions,
): Promise<CommandResult> {
  assertToolBinary(tool, opts.binaryPath);
  const home = homedir();
  let finalArgv: string[];
  let env: Record<string, string>;
  if (tool === 'git') {
    finalArgv = buildGitReadArgv(argv);
    env = buildGitEnv(home, opts.env);
  } else if (tool === 'docker') {
    finalArgv = buildDockerReadArgv(argv, opts.pinnedContext);
    if (opts.env !== undefined && Object.keys(opts.env).length > 0) {
      throw new CommandRejectedError('docker calls take no per-call env');
    }
    env = buildDockerEnv(home);
  } else {
    throw new CommandRejectedError(`unknown tool ${String(tool)}`);
  }
  return execFileHardened(opts.binaryPath, finalArgv, {
    env,
    cwd: opts.cwd ?? home,
    timeoutMs: opts.timeoutMs ?? DEFAULT_READ_TIMEOUT_MS,
    maxBuffer: opts.maxBuffer ?? (tool === 'docker' ? DOCKER_MAX_BUFFER : DEFAULT_MAX_BUFFER),
    ...(opts.signal ? { signal: opts.signal } : {}),
  });
}
