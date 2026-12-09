// Agent-host sessions (spec 5.3): worktree summaries (read tools only, cwd = the empty dir) and
// Docker reads (no tools, no MCP server). At most two sessions run at once. Each session checks
// the CLI's init message against its exact tool allowlist and stops if anything else is there.
// Auth status comes from the SDK (accountInfo on an idle session) and is cached; credential
// files are never read.
import { readdir, stat } from 'node:fs/promises';
import { userInfo } from 'node:os';
import path from 'node:path';
import {
  query as sdkQuery,
  type AccountInfo,
  type Options,
  type SDKMessage,
  type SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import type {
  AgentHostConfig,
  AgentSummary,
  AppError,
  AuthStatus,
  DockerItem,
  WorktreeItem,
} from '@shared/contracts';
import { checkSummaryRoot } from '@node/git/summary-root';
import { buildDockerPrompt, buildSummaryPrompt } from './prompts';
import { createReadToolsServer, type GitRead } from './read-tools';
import {
  allowedToolsFor,
  buildHardenedOptions,
  serverNameFor,
  type SessionType,
} from './sdk-options';

export const MAX_CONCURRENT_SESSIONS = 2;
export const SESSION_TIMEOUT_MS: Record<SessionType, number> = {
  summary: 180_000,
  docker_read: 90_000,
  chat: 300_000,
};
export const AUTH_CACHE_TTL_MS = 5 * 60_000;
export const AUTH_PROBE_TIMEOUT_MS = 30_000;

export type AuthState = AuthStatus['state'];

/** The part of the SDK Query the sessions use. */
export interface QueryLike extends AsyncIterable<SDKMessage> {
  close?(): void;
  accountInfo?(): Promise<AccountInfo>;
}

export type QueryFn = (params: {
  prompt: string | AsyncIterable<SDKUserMessage>;
  options?: Options;
}) => QueryLike;

export interface SessionDeps {
  query: QueryFn;
  now(): number;
  /** Login short name for the agent env's USER. */
  username(): string;
  /** Throws unless `dir` is an empty, private directory (so no .mcp.json or .claude loads). */
  checkEmptyCwd(dir: string): Promise<void>;
  gitRead?: GitRead;
}

export async function assertEmptyPrivateDir(dir: string): Promise<void> {
  if (!path.isAbsolute(dir)) throw new Error('agent cwd must be absolute');
  const st = await stat(dir);
  if (!st.isDirectory()) throw new Error('agent cwd is not a directory');
  if ((st.mode & 0o077) !== 0) throw new Error('agent cwd must be private (0700)');
  const uid = process.getuid?.();
  if (uid !== undefined && st.uid !== uid) throw new Error('agent cwd is not owned by the user');
  if ((await readdir(dir)).length > 0) throw new Error('agent cwd is not empty');
}

export const defaultSessionDeps: SessionDeps = {
  query: (params) => sdkQuery(params),
  now: () => Date.now(),
  checkEmptyCwd: assertEmptyPrivateDir,
  username: () => userInfo().username,
};

// ---------------------------------------------------------------------------------------
// Output

/** The JSON object the model must reply with. */
export const ModelSummarySchema = z.object({
  one_line: z.string().trim().min(1).max(500),
  full: z.string().trim().min(1).max(20000),
});

/** Parses the final result text; null when it is not the expected JSON object. */
export function parseSummaryOutput(text: string): AgentSummary | null {
  if (typeof text !== 'string') return null;
  let body = text.trim();
  const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(body);
  if (fence?.[1] !== undefined) body = fence[1].trim();
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.slice(start, end + 1));
  } catch {
    return null;
  }
  const result = ModelSummarySchema.safeParse(parsed);
  if (!result.success) return null;
  return { oneLine: result.data.one_line, full: result.data.full };
}

// ---------------------------------------------------------------------------------------
// One session

export type SessionOutcome = { ok: true; summary: AgentSummary } | { ok: false; error: AppError };

export interface InitReport {
  tools: string[];
  mcpServers: { name: string; status: string; source?: string }[];
  permissionMode: string;
  claudeCodeVersion: string;
}

export interface SessionReport {
  outcome: SessionOutcome;
  init: InitReport | null;
  resultSeen: boolean;
  resultSubtype: string | null;
  authFailed: boolean;
}

export interface SessionSpec {
  sessionType: SessionType;
  config: AgentHostConfig;
  prompt: string;
  /** Worktree root for the read tools (summary sessions only). */
  worktreeRoot?: string;
  maxTurns?: number;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export const AUTH_ERRORS = new Set(['authentication_failed', 'oauth_org_not_allowed']);

function err(code: AppError['code'], message: string, retryable?: boolean): SessionOutcome {
  return {
    ok: false,
    error: { code, message, ...(retryable === undefined ? {} : { retryable }) },
  };
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const sa = [...a].sort();
  const sb = [...b].sort();
  return sa.every((v, i) => v === sb[i]);
}

/** Checks the init message against the session's allowlist; returns a reason when it fails. */
export function checkInit(sessionType: SessionType, init: InitReport): string | null {
  if (!sameSet(init.tools, allowedToolsFor(sessionType))) return 'tool list does not match';
  if (init.permissionMode !== 'default') return 'permission mode is not default';
  const expectedName = serverNameFor(sessionType);
  const expectedServers = expectedName === null ? [] : [expectedName];
  const servers = init.mcpServers.map((s) => s.name);
  if (!servers.every((name) => expectedServers.includes(name))) return 'unexpected MCP server';
  if (init.mcpServers.some((s) => s.source !== undefined && s.source !== 'sdk')) {
    return 'MCP server from configuration';
  }
  return null;
}

/** Runs one hardened session to its result message. Never throws. */
export async function runHardenedSession(
  deps: SessionDeps,
  spec: SessionSpec,
): Promise<SessionReport> {
  const report: SessionReport = {
    outcome: err('INTERNAL', 'session did not finish'),
    init: null,
    resultSeen: false,
    resultSubtype: null,
    authFailed: false,
  };
  const controller = new AbortController();
  const onAbort = (): void => controller.abort();
  spec.signal?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(
    () => controller.abort(),
    spec.timeoutMs ?? SESSION_TIMEOUT_MS[spec.sessionType],
  );
  timer.unref?.();
  let q: QueryLike | null = null;
  try {
    if (spec.signal?.aborted) {
      report.outcome = err('CANCELLED', 'cancelled');
      return report;
    }
    try {
      await deps.checkEmptyCwd(spec.config.emptyCwd);
    } catch {
      report.outcome = err(
        'AGENT_UNAVAILABLE',
        'agent working directory is not an empty private dir',
      );
      return report;
    }
    let options: Options;
    try {
      const readToolsServer =
        spec.sessionType === 'summary'
          ? createReadToolsServer({
              root: requireRoot(spec.worktreeRoot),
              gitPath: spec.config.gitPath,
              home: spec.config.home,
              ...(deps.gitRead ? { gitRead: deps.gitRead } : {}),
            })
          : undefined;
      options = buildHardenedOptions({
        sessionType: spec.sessionType,
        claudePath: spec.config.claudePath,
        agentPath: spec.config.agentPath,
        home: spec.config.home,
        user: deps.username(),
        cwd: spec.config.emptyCwd,
        abortController: controller,
        ...(readToolsServer ? { readToolsServer } : {}),
        ...(spec.maxTurns === undefined ? {} : { maxTurns: spec.maxTurns }),
      });
    } catch (e) {
      report.outcome = err('VALIDATION_FAILED', e instanceof Error ? e.message : 'invalid session');
      return report;
    }

    q = deps.query({ prompt: spec.prompt, options });
    let resultText: string | null = null;
    for await (const msg of q) {
      if (msg.type === 'system' && msg.subtype === 'init') {
        report.init = {
          tools: [...msg.tools],
          mcpServers: msg.mcp_servers.map((s) => ({ ...s })),
          permissionMode: msg.permissionMode,
          claudeCodeVersion: msg.claude_code_version,
        };
        const reason = checkInit(spec.sessionType, report.init);
        if (reason !== null) {
          controller.abort();
          report.outcome = err('AGENT_UNAVAILABLE', `agent refused: ${reason}`);
          return report;
        }
      } else if (msg.type === 'assistant') {
        if (msg.error !== undefined && AUTH_ERRORS.has(msg.error)) report.authFailed = true;
      } else if (msg.type === 'result') {
        report.resultSeen = true;
        report.resultSubtype = msg.subtype;
        if (msg.subtype === 'success' && !msg.is_error) resultText = msg.result;
        else if (msg.subtype === 'success') resultText = null;
        break;
      }
    }

    if (report.authFailed) {
      report.outcome = err('AUTH_REQUIRED', 'Claude sign-in required');
    } else if (controller.signal.aborted && !report.resultSeen) {
      report.outcome = spec.signal?.aborted
        ? err('CANCELLED', 'cancelled')
        : err('TIMEOUT', 'agent session timed out', true);
    } else if (report.init === null) {
      report.outcome = err('AGENT_UNAVAILABLE', 'agent did not report its tools');
    } else if (!report.resultSeen) {
      report.outcome = err('AGENT_UNAVAILABLE', 'agent ended without a result', true);
    } else if (resultText === null) {
      report.outcome = err(
        'INTERNAL',
        `agent session failed (${report.resultSubtype ?? 'unknown'})`,
        true,
      );
    } else {
      const summary = parseSummaryOutput(resultText);
      report.outcome = summary
        ? { ok: true, summary }
        : err('INTERNAL', 'agent returned malformed summary output', true);
    }
    return report;
  } catch (e) {
    if (controller.signal.aborted) {
      report.outcome = spec.signal?.aborted
        ? err('CANCELLED', 'cancelled')
        : err('TIMEOUT', 'agent session timed out', true);
    } else {
      report.outcome = err(
        'AGENT_UNAVAILABLE',
        e instanceof Error ? e.message.slice(0, 300) : 'agent failed',
        true,
      );
    }
    return report;
  } finally {
    clearTimeout(timer);
    spec.signal?.removeEventListener('abort', onAbort);
    try {
      q?.close?.();
    } catch {
      // already closed
    }
  }
}

function requireRoot(root: string | undefined): string {
  if (root === undefined || !path.isAbsolute(root))
    throw new Error('worktree root must be absolute');
  return root;
}

// ---------------------------------------------------------------------------------------
// Concurrency

export class Semaphore {
  private active = 0;
  private readonly waiters: (() => void)[] = [];
  constructor(private readonly limit: number) {}

  get running(): number {
    return this.active;
  }

  async acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) throw new Error('cancelled');
    if (this.active < this.limit) {
      this.active += 1;
      return this.releaser();
    }
    await new Promise<void>((resolve, reject) => {
      const wake = (): void => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      };
      const onAbort = (): void => {
        const i = this.waiters.indexOf(wake);
        if (i !== -1) this.waiters.splice(i, 1);
        reject(new Error('cancelled'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.waiters.push(wake);
    });
    this.active += 1;
    return this.releaser();
  }

  private releaser(): () => void {
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this.active -= 1;
      this.waiters.shift()?.();
    };
  }
}

// ---------------------------------------------------------------------------------------
// Auth

/** Signed in when the SDK reports an account, a token or API-key source, or a non-Anthropic provider. */
export function classifyAccount(info: AccountInfo | null | undefined): AuthState {
  if (!info) return 'signed_out';
  if (info.apiProvider !== undefined && info.apiProvider !== 'firstParty') return 'signed_in';
  if (typeof info.email === 'string' && info.email.length > 0) return 'signed_in';
  if (info.tokenSource !== undefined && info.tokenSource !== 'none') return 'signed_in';
  if (info.apiKeySource !== undefined && info.apiKeySource !== 'none') return 'signed_in';
  return 'signed_out';
}

/** A prompt stream that yields nothing until aborted: the CLI starts and answers control requests. */
function idlePrompt(signal: AbortSignal): AsyncIterable<SDKUserMessage> {
  return {
    [Symbol.asyncIterator]: () => ({
      next: () =>
        new Promise<IteratorResult<SDKUserMessage>>((resolve) => {
          const done = (): void => resolve({ done: true, value: undefined });
          if (signal.aborted) done();
          else signal.addEventListener('abort', done, { once: true });
        }),
    }),
  };
}

// ---------------------------------------------------------------------------------------
// Session manager

export class AgentSessions {
  private config: AgentHostConfig | null = null;
  private readonly gate = new Semaphore(MAX_CONCURRENT_SESSIONS);
  private auth: { state: AuthState; at: number } | null = null;
  private authInFlight: Promise<AuthState> | null = null;

  constructor(
    private readonly deps: SessionDeps = defaultSessionDeps,
    config?: AgentHostConfig,
  ) {
    if (config) this.configure(config);
  }

  configure(config: AgentHostConfig): void {
    for (const p of [config.claudePath, config.home, config.emptyCwd]) {
      if (!path.isAbsolute(p) || p.includes('\0')) throw new Error('config paths must be absolute');
    }
    if (config.gitPath !== null && !path.isAbsolute(config.gitPath)) {
      throw new Error('gitPath must be absolute');
    }
    if (!config.agentPath.split(':').every((d) => path.isAbsolute(d))) {
      throw new Error('agentPath must list absolute directories');
    }
    this.config = { ...config };
    this.auth = null;
  }

  get isConfigured(): boolean {
    return this.config !== null;
  }

  get running(): number {
    return this.gate.running;
  }

  /**
   * The item's path comes from `git worktree list` in a repository that may be hostile, so it is
   * checked again here (main checks first): no missing or prunable worktree, and the root must
   * hold its own .git entry. The read tools then re-check the root on every call.
   */
  async summarizeWorktree(item: WorktreeItem, signal?: AbortSignal): Promise<SessionOutcome> {
    const root = await checkSummaryRoot(item).catch(() => ({
      ok: false as const,
      reason: 'worktree could not be checked',
    }));
    if (!root.ok) {
      return err('ACTION_NOT_APPLICABLE', `summary unavailable: ${root.reason}`);
    }
    return this.run(
      {
        sessionType: 'summary',
        prompt: buildSummaryPrompt(item),
        worktreeRoot: item.path,
      },
      signal,
    );
  }

  async readDocker(item: DockerItem, signal?: AbortSignal): Promise<SessionOutcome> {
    return this.run({ sessionType: 'docker_read', prompt: buildDockerPrompt(item) }, signal);
  }

  /**
   * What a chat session needs before it starts: the config, or the reason it cannot run (not
   * configured, or the cached sign-in verdict is signed out). Chat sessions are not counted by
   * the summary gate: main allows one chat message at a time, so a long summary queue cannot
   * starve the user's chat.
   */
  prepareChat():
    { ok: true; config: AgentHostConfig; deps: SessionDeps } | { ok: false; error: AppError } {
    if (this.config === null) {
      return {
        ok: false,
        error: { code: 'AGENT_UNAVAILABLE', message: 'agent host is not configured' },
      };
    }
    if (this.auth?.state === 'signed_out' && this.freshAuth()) {
      return { ok: false, error: { code: 'AUTH_REQUIRED', message: 'Claude sign-in required' } };
    }
    return { ok: true, config: this.config, deps: this.deps };
  }

  /** A session saw an authentication failure: remember the signed-out state. */
  markSignedOut(): void {
    this.auth = { state: 'signed_out', at: this.deps.now() };
  }

  /** Runs any session spec under the concurrency gate (also used by the probe). */
  async runReport(
    spec: Omit<SessionSpec, 'config' | 'signal'>,
    signal?: AbortSignal,
  ): Promise<SessionReport | SessionOutcome> {
    const config = this.config;
    if (config === null) return err('AGENT_UNAVAILABLE', 'agent host is not configured');
    if (this.auth?.state === 'signed_out' && this.freshAuth()) {
      return err('AUTH_REQUIRED', 'Claude sign-in required');
    }
    let release: () => void;
    try {
      release = await this.gate.acquire(signal);
    } catch {
      return err('CANCELLED', 'cancelled');
    }
    try {
      const report = await runHardenedSession(this.deps, {
        ...spec,
        config,
        ...(signal ? { signal } : {}),
      });
      if (report.authFailed) this.auth = { state: 'signed_out', at: this.deps.now() };
      return report;
    } finally {
      release();
    }
  }

  private async run(
    spec: Omit<SessionSpec, 'config' | 'signal'>,
    signal?: AbortSignal,
  ): Promise<SessionOutcome> {
    const r = await this.runReport(spec, signal);
    return 'outcome' in r ? r.outcome : r;
  }

  private freshAuth(): boolean {
    return this.auth !== null && this.deps.now() - this.auth.at < AUTH_CACHE_TTL_MS;
  }

  /** Cached auth state from the SDK; `force` re-asks. Never reads credential files. */
  async authStatus(force = false): Promise<AuthState> {
    if (this.config === null) return 'unavailable';
    if (!force && this.auth !== null && this.freshAuth()) return this.auth.state;
    this.authInFlight ??= this.probeAuth(this.config).finally(() => {
      this.authInFlight = null;
    });
    const state = await this.authInFlight;
    if (state !== 'unavailable') this.auth = { state, at: this.deps.now() };
    return state;
  }

  private async probeAuth(config: AgentHostConfig): Promise<AuthState> {
    try {
      await this.deps.checkEmptyCwd(config.emptyCwd);
    } catch {
      return 'unavailable';
    }
    const controller = new AbortController();
    let q: QueryLike | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const options = buildHardenedOptions({
        sessionType: 'docker_read',
        claudePath: config.claudePath,
        agentPath: config.agentPath,
        home: config.home,
        user: this.deps.username(),
        cwd: config.emptyCwd,
        abortController: controller,
      });
      q = this.deps.query({ prompt: idlePrompt(controller.signal), options });
      if (typeof q.accountInfo !== 'function') return 'unavailable';
      const info = await Promise.race([
        q.accountInfo(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error('auth probe timed out')),
            AUTH_PROBE_TIMEOUT_MS,
          );
          timer.unref?.();
        }),
      ]);
      return classifyAccount(info);
    } catch {
      return 'unavailable';
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      controller.abort();
      try {
        q?.close?.();
      } catch {
        // already closed
      }
    }
  }
}
