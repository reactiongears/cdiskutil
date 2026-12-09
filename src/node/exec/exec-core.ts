// The only module that imports node:child_process (enforced by cdu/import-boundaries).
// Only run-command.ts, src/main/cleanup/run-mutating.ts and tool-locator.ts may import it.
//
// execFile with an absolute binary, an argv array and an explicit env. No shell option is
// ever passed. A global cap keeps at most GIT_CONCURRENCY git processes in flight.
import { execFile } from 'node:child_process';
import path from 'node:path';

export interface CommandResult {
  /** Process exit code; null when the process was killed (timeout) by a signal. */
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export interface ExecHardenedOptions {
  /** The complete child env. Never merged with process.env. */
  env: Record<string, string>;
  /** Absolute working directory. */
  cwd: string;
  timeoutMs: number;
  maxBuffer: number;
  signal?: AbortSignal;
  /**
   * Runs synchronously right before spawning (after any wait for a git slot). Throwing
   * here aborts the call without spawning; run-mutating uses it to re-check the permit.
   */
  preSpawn?: () => void;
}

export const GIT_CONCURRENCY = 8;
export const DOCKER_MAX_BUFFER = 64 * 1024 * 1024;
export const DEFAULT_MAX_BUFFER = 32 * 1024 * 1024;

class Semaphore {
  private active = 0;
  private readonly waiters: Array<() => void> = [];
  constructor(private readonly limit: number) {}

  acquire(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(abortError());
    if (this.active < this.limit) {
      this.active += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const grant = (): void => {
        signal?.removeEventListener('abort', onAbort);
        this.active += 1;
        resolve();
      };
      const onAbort = (): void => {
        const idx = this.waiters.indexOf(grant);
        if (idx !== -1) this.waiters.splice(idx, 1);
        reject(abortError());
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.waiters.push(grant);
    });
  }

  release(): void {
    this.active -= 1;
    const next = this.waiters.shift();
    if (next) next();
  }
}

const gitSlots = new Semaphore(GIT_CONCURRENCY);

function abortError(): Error {
  const err = new Error('The operation was aborted');
  err.name = 'AbortError';
  return err;
}

interface ExecFileError extends Error {
  code?: number | string | null;
  killed?: boolean;
  signal?: NodeJS.Signals | null;
}

/**
 * Spawns `binary` with `argv`. Resolves for any exit status (including non-zero and
 * timeouts); rejects only when the process cannot be spawned, output exceeds maxBuffer,
 * the call is aborted, or preSpawn throws.
 */
export async function execFileHardened(
  binary: string,
  argv: readonly string[],
  opts: ExecHardenedOptions,
): Promise<CommandResult> {
  if (typeof binary !== 'string' || !path.isAbsolute(binary) || binary.includes('\0')) {
    throw new Error('execFileHardened needs an absolute binary path');
  }
  if (!path.isAbsolute(opts.cwd)) throw new Error('execFileHardened needs an absolute cwd');
  if (argv.some((a) => typeof a !== 'string' || a.includes('\0'))) {
    throw new Error('execFileHardened argv must be NUL-free strings');
  }

  const isGit = path.basename(binary) === 'git';
  if (isGit) await gitSlots.acquire(opts.signal);
  try {
    if (opts.signal?.aborted) throw abortError();
    opts.preSpawn?.();
    return await new Promise<CommandResult>((resolve, reject) => {
      execFile(
        binary,
        [...argv],
        {
          env: { ...opts.env },
          cwd: opts.cwd,
          timeout: opts.timeoutMs,
          maxBuffer: opts.maxBuffer,
          killSignal: 'SIGKILL',
          windowsHide: true,
          encoding: 'utf8',
          ...(opts.signal ? { signal: opts.signal } : {}),
        },
        (error: ExecFileError | null, stdout: string, stderr: string) => {
          if (!error) {
            resolve({ exitCode: 0, stdout, stderr, timedOut: false });
            return;
          }
          if (error.name === 'AbortError' || opts.signal?.aborted) {
            reject(abortError());
            return;
          }
          if (typeof error.code === 'number') {
            resolve({ exitCode: error.code, stdout, stderr, timedOut: false });
            return;
          }
          if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
            reject(new Error(`output exceeded maxBuffer (${opts.maxBuffer} bytes)`));
            return;
          }
          if (error.killed) {
            // Node kills only on timeout, abort or maxBuffer; the other two are handled above.
            resolve({ exitCode: null, stdout, stderr, timedOut: true });
            return;
          }
          if (typeof error.code === 'string') {
            reject(new Error(`could not run ${path.basename(binary)} (${error.code})`));
            return;
          }
          // Killed by an outside signal.
          resolve({ exitCode: null, stdout, stderr, timedOut: false });
        },
      );
    });
  } finally {
    if (isGit) gitSlots.release();
  }
}
