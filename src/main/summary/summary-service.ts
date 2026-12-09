// Summary service (spec 4 summary table, 5.3): what summary:get / summary:regenerate return.
//
// summary:get order: cached row for (itemId, fingerprint), whatever its age -> auto-generation
// switch -> worktree root check -> negative cache -> sign-in state -> generation. The root check
// refuses worktrees git reports as missing or prunable and roots without their own .git entry
// (a crafted repository can list a "worktree" anywhere, e.g. ~/.aws); the agent host checks again. Generations run through a small queue
// (concurrency 2, one job per key, a timeout per running job). A failure is remembered for a short
// while so a failing item is not retried on every render. Rescans never regenerate: a new
// fingerprint is simply a different key. summary:regenerate skips the cache and the negative cache.
//
// Never imports src/main/cleanup/** or src/main/plan/confirmation.ts (lint rule).
import type {
  AgentSummary,
  AuthStatus,
  ErrorCode,
  SummaryState,
  WorktreeItem,
} from '@shared/contracts';
import { checkSummaryRoot, type SummaryRootCheck } from '@node/git/summary-root';
import type { CacheStore } from '../cache/cache-store';
import type { SummaryAgent } from '../agent/agent-host-client';
import { IpcError } from '../ipc/gateway';
import type { RegisteredItem, ScanRegistry } from '../scan/scan-registry';

export const SUMMARY_CONCURRENCY = 2;
export const SUMMARY_JOB_TIMEOUT_MS = 120_000;
export const SUMMARY_NEGATIVE_TTL_MS = 30_000;
export const AUTH_CACHE_TTL_MS = 10_000;

type UnavailableReason = Extract<SummaryState, { state: 'unavailable' }>['reason'];

export interface SummaryServiceOptions {
  registry: Pick<ScanRegistry, 'get'>;
  cache: Pick<CacheStore, 'getSummary' | 'putSummary'>;
  settings: { get(): { summaryAutoGenerate: boolean } };
  agent: SummaryAgent;
  /** Whether a worktree may root a summary session; defaults to checkSummaryRoot (real fs). */
  checkWorktreeRoot?: (item: WorktreeItem) => Promise<SummaryRootCheck>;
  concurrency?: number;
  jobTimeoutMs?: number;
  negativeTtlMs?: number;
  authTtlMs?: number;
  now?: () => number;
}

export interface SummaryService {
  get(itemId: string): Promise<SummaryState>;
  /** Forces a generation (user action); still needs the agent and a signed-in user. */
  regenerate(itemId: string): Promise<SummaryState>;
  /** The agent host's sign-in state, cached briefly; 'unavailable' when the agent is down. */
  authStatus(): Promise<AuthStatus>;
}

interface NegativeEntry {
  reason: UnavailableReason;
  until: number;
}

function reasonFor(code: ErrorCode): UnavailableReason {
  switch (code) {
    case 'AUTH_REQUIRED':
      return 'auth_required';
    case 'AGENT_UNAVAILABLE':
    case 'TOOL_MISSING':
      return 'agent_unavailable';
    // The agent host refused the worktree root (its own copy of the root check).
    case 'ACTION_NOT_APPLICABLE':
      return 'not_summarizable';
    default:
      return 'failed';
  }
}

function errorCode(err: unknown): ErrorCode {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? (code as ErrorCode) : 'INTERNAL';
}

export function createSummaryService(options: SummaryServiceOptions): SummaryService {
  const { registry, cache, settings, agent } = options;
  const concurrency = Math.max(1, options.concurrency ?? SUMMARY_CONCURRENCY);
  const jobTimeoutMs = options.jobTimeoutMs ?? SUMMARY_JOB_TIMEOUT_MS;
  const negativeTtlMs = options.negativeTtlMs ?? SUMMARY_NEGATIVE_TTL_MS;
  const authTtlMs = options.authTtlMs ?? AUTH_CACHE_TTL_MS;
  const now = options.now ?? Date.now;
  const checkWorktreeRoot = options.checkWorktreeRoot ?? checkSummaryRoot;

  const inFlight = new Map<string, Promise<SummaryState>>();
  const negative = new Map<string, NegativeEntry>();
  const waiting: (() => void)[] = [];
  let running = 0;

  let authCache: { state: AuthStatus['state']; until: number } | null = null;
  let authInFlight: Promise<AuthStatus['state']> | null = null;

  // -- sign-in state -------------------------------------------------------------------------

  async function authState(): Promise<AuthStatus['state']> {
    if (authCache !== null && authCache.until > now()) return authCache.state;
    authInFlight ??= (async () => {
      try {
        const state = await agent.authStatus();
        authCache = { state, until: now() + authTtlMs };
        return state;
      } catch {
        authCache = null;
        return 'unavailable' as const;
      } finally {
        authInFlight = null;
      }
    })();
    return authInFlight;
  }

  // -- queue ---------------------------------------------------------------------------------

  async function acquire(): Promise<void> {
    if (running < concurrency) {
      running += 1;
      return;
    }
    await new Promise<void>((resolve) => waiting.push(resolve));
    // The releasing job handed its slot over: `running` already counts this one.
  }

  function release(): void {
    const next = waiting.shift();
    if (next === undefined) running -= 1;
    else next();
  }

  /** Runs the agent call for one entry, failing after the job timeout even if it ignores abort. */
  async function runAgent(entry: RegisteredItem): Promise<AgentSummary> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new IpcError('TIMEOUT', 'The summary took too long'));
      }, jobTimeoutMs);
    });
    const call =
      entry.kind === 'worktree'
        ? agent.summarizeWorktree(entry.item, { signal: controller.signal })
        : agent.summarizeDocker(entry.item, { signal: controller.signal });
    // If the timeout wins, the agent call's eventual rejection must not go unhandled.
    call.catch(() => undefined);
    try {
      return await Promise.race([call, timedOut]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function generate(key: string, entry: RegisteredItem): Promise<SummaryState> {
    await acquire();
    try {
      const summary = await runAgent(entry);
      const generatedAt = now();
      cache.putSummary({
        itemId: entry.itemId,
        fingerprint: entry.fingerprint,
        oneLine: summary.oneLine,
        full: summary.full,
        generatedAt,
      });
      negative.delete(key);
      return readyState(entry, summary.oneLine, summary.full, generatedAt);
    } catch (err) {
      const reason = reasonFor(errorCode(err));
      if (reason === 'auth_required') authCache = null;
      negative.set(key, { reason, until: now() + negativeTtlMs });
      return { state: 'unavailable', reason };
    } finally {
      release();
    }
  }

  function enqueue(key: string, entry: RegisteredItem): Promise<SummaryState> {
    const existing = inFlight.get(key);
    if (existing !== undefined) return existing;
    const job = generate(key, entry).finally(() => {
      if (inFlight.get(key) === job) inFlight.delete(key);
    });
    inFlight.set(key, job);
    return job;
  }

  // -- entry points --------------------------------------------------------------------------

  function keyOf(entry: RegisteredItem): string {
    return `${entry.itemId}\u0000${entry.fingerprint}`;
  }

  /** True when the entry is a worktree that must not root a summary session. */
  async function refusedRoot(entry: RegisteredItem): Promise<boolean> {
    if (entry.kind !== 'worktree') return false;
    try {
      return !(await checkWorktreeRoot(entry.item)).ok;
    } catch {
      return true;
    }
  }

  function lookup(itemId: string): RegisteredItem {
    const entry = registry.get(itemId);
    if (entry === undefined) throw new IpcError('NOT_FOUND', 'That item is not in the latest scan');
    return entry;
  }

  async function get(itemId: string): Promise<SummaryState> {
    const entry = lookup(itemId);
    const cached = cache.getSummary(entry.itemId, entry.fingerprint);
    if (cached !== undefined) {
      return readyState(entry, cached.oneLine, cached.full, cached.generatedAt);
    }
    if (!settings.get().summaryAutoGenerate) return { state: 'unavailable', reason: 'disabled' };

    const key = keyOf(entry);
    if (inFlight.has(key)) return enqueue(key, entry);
    if (await refusedRoot(entry)) return { state: 'unavailable', reason: 'not_summarizable' };
    const failed = negative.get(key);
    if (failed !== undefined) {
      if (failed.until > now()) return { state: 'unavailable', reason: failed.reason };
      negative.delete(key);
    }

    const auth = await authState();
    if (auth === 'signed_out') return { state: 'unavailable', reason: 'auth_required' };
    if (auth === 'unavailable') return { state: 'unavailable', reason: 'agent_unavailable' };
    return enqueue(key, entry);
  }

  async function regenerate(itemId: string): Promise<SummaryState> {
    const entry = lookup(itemId);
    const key = keyOf(entry);
    if (inFlight.has(key)) return enqueue(key, entry);
    if (await refusedRoot(entry)) return { state: 'unavailable', reason: 'not_summarizable' };
    negative.delete(key);
    const auth = await authState();
    if (auth === 'signed_out') return { state: 'unavailable', reason: 'auth_required' };
    if (auth === 'unavailable') return { state: 'unavailable', reason: 'agent_unavailable' };
    return enqueue(key, entry);
  }

  return {
    get,
    regenerate,
    async authStatus() {
      return { state: await authState() };
    },
  };
}

function readyState(
  entry: RegisteredItem,
  oneLine: string,
  full: string,
  generatedAt: number,
): SummaryState {
  return {
    state: 'ready',
    oneLine,
    full,
    generatedAt,
    fingerprint: entry.fingerprint,
    headSha: entry.kind === 'worktree' ? entry.item.headSha : null,
  };
}
