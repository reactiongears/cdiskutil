// Main-side client of the agent host utility process (spec 5.3).
//
// The host is forked lazily by UtilityHost on the first request. Before any session main sends
// `configure` exactly once per child: the claude path, ToolLocator's fixed agent PATH, the home
// directory and the empty agent cwd (<userData>/agent-empty-cwd, mode 0700, created and verified
// empty here). A child that crashes or goes silent is restarted by UtilityHost on the next
// request; the configured flag is dropped on every crash so the new child is configured again.
// In-flight requests of a crashed child fail with AGENT_UNAVAILABLE; nothing the child does can
// throw into main or touch the scan and cleanup services.
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import {
  AgentHostEventSchema,
  AgentHostResponseSchema,
  ChatToolRequestSchema,
  type AgentHostConfig,
  type AgentHostEvent,
  type AgentHostRequest,
  type AgentHostResponse,
  type AgentSummary,
  type AuthStatus,
  type ChatEvent,
  type ChatToolReply,
  type ChatToolRequest,
  type DockerItem,
  type WorktreeItem,
} from '@shared/contracts';
import { RpcError } from '@node/rpc/port-rpc';
import type { ToolLocator } from '@node/tool-locator';
import { IpcError } from '../ipc/gateway';
import {
  createUtilityHost,
  type CrashInfo,
  type UtilityHost,
  type UtilityHostDeps,
} from '../utility/utility-host';

export const AGENT_EMPTY_CWD_NAME = 'agent-empty-cwd';
/** Time allowed for the configure round trip. */
export const CONFIGURE_TIMEOUT_MS = 10_000;

export type AuthState = AuthStatus['state'];

type AgentUtilityHost = UtilityHost<
  AgentHostResponse,
  AgentHostEvent,
  AgentHostRequest,
  ChatToolRequest
>;

/** `onEvent` and `setRequestHandler` are needed for chat only; summaries work without them. */
export type AgentHostTransport = Pick<AgentUtilityHost, 'request' | 'onCrash' | 'stop'> &
  Partial<Pick<AgentUtilityHost, 'onEvent' | 'setRequestHandler'>>;

/** Answers one chat tool call of the agent host (list_items, get_item_details, plan_cleanup). */
export type ChatToolHandler = (
  request: ChatToolRequest,
  ctx: { signal: AbortSignal },
) => Promise<ChatToolReply>;

/** What the chat service needs from the agent. */
export interface ChatAgent {
  /** Starts a chat message; events follow through onChatEvent. Rejects when it could not start. */
  chatSend(messageId: string, text: string): Promise<void>;
  /** True when the agent had that message running. */
  chatAbort(messageId: string): Promise<boolean>;
  onChatEvent(listener: (event: ChatEvent) => void): () => void;
  /** The handler for the agent's chat tool calls; the last one set wins. */
  setChatToolHandler(handler: ChatToolHandler | null): void;
  onCrash(listener: (info: CrashInfo) => void): () => void;
}

/** What the summary service needs from the agent. */
export interface SummaryAgent {
  authStatus(force?: boolean): Promise<AuthState>;
  summarizeWorktree(item: WorktreeItem, options?: AgentCallOptions): Promise<AgentSummary>;
  summarizeDocker(item: DockerItem, options?: AgentCallOptions): Promise<AgentSummary>;
}

export interface AgentCallOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface AgentHostClient extends SummaryAgent, ChatAgent {
  /** Runs the configure step now (otherwise it happens before the first request). */
  ensureConfigured(): Promise<void>;
  onCrash(listener: (info: CrashInfo) => void): () => void;
  stop(): void;
}

type ToolLocatorLike = Pick<ToolLocator, 'locateAll' | 'agentPath'>;

export interface AgentHostClientOptions {
  host: AgentHostTransport;
  locator: ToolLocatorLike;
  /** Electron's userData directory. */
  userData: string;
  home: string;
  /** Replaces the node:fs/promises calls used for the empty cwd (tests). */
  fs?: Pick<typeof fsp, 'mkdir' | 'chmod' | 'lstat' | 'readdir' | 'rename'>;
  configureTimeoutMs?: number;
}

export interface AgentUtilityHostOptions {
  deps: UtilityHostDeps;
  /** UTILITY_ENTRIES.agentHost (src/main/utility/entries.ts). */
  entryPath: string;
  requestTimeoutMs?: number;
}

/** The UtilityHost for the agent host entry. Nothing is forked until the first request. */
export function createAgentUtilityHost(options: AgentUtilityHostOptions): AgentUtilityHost {
  return createUtilityHost<AgentHostResponse, AgentHostEvent, AgentHostRequest, ChatToolRequest>({
    name: 'agent-host',
    entryPath: options.entryPath,
    deps: options.deps,
    responseSchema: AgentHostResponseSchema,
    eventSchema: AgentHostEventSchema,
    childRequestSchema: ChatToolRequestSchema,
    ...(options.requestTimeoutMs === undefined
      ? {}
      : { requestTimeoutMs: options.requestTimeoutMs }),
  });
}

function unavailable(message: string): IpcError {
  return new IpcError('AGENT_UNAVAILABLE', message, true);
}

/**
 * Creates <userData>/agent-empty-cwd (0700) and guarantees it is empty: a stray entry would be
 * visible to a session whose cwd it is. Nothing is ever deleted here (fs.rm is reserved for the
 * build-dirs and scratch-dir modules): a non-empty directory is renamed aside to
 * agent-empty-cwd.stale-<timestamp> and a fresh empty one is created in its place.
 */
export async function prepareEmptyCwd(
  userData: string,
  fs: NonNullable<AgentHostClientOptions['fs']> = fsp,
  now: () => number = Date.now,
): Promise<string> {
  const dir = path.join(userData, AGENT_EMPTY_CWD_NAME);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  let st = await fs.lstat(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw unavailable('agent working directory is not a plain directory');
  }
  if ((await fs.readdir(dir)).length > 0) {
    await fs.rename(dir, `${dir}.stale-${now()}`);
    await fs.mkdir(dir, { mode: 0o700 });
    st = await fs.lstat(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw unavailable('agent working directory is not a plain directory');
    }
  }
  await fs.chmod(dir, 0o700);
  if ((await fs.readdir(dir)).length > 0) {
    throw unavailable('agent working directory could not be emptied');
  }
  return dir;
}

export function createAgentHostClient(options: AgentHostClientOptions): AgentHostClient {
  const { host, locator } = options;
  const fs = options.fs ?? fsp;
  const configureTimeoutMs = options.configureTimeoutMs ?? CONFIGURE_TIMEOUT_MS;
  let configured: Promise<void> | null = null;
  let crashes = 0;
  let seq = 0;

  const unsubscribe = host.onCrash(() => {
    crashes += 1;
    configured = null;
  });

  function nextId(prefix: string): string {
    seq += 1;
    return `${prefix}-${seq}`;
  }

  /** Maps transport failures to the taxonomy: a dead child is AGENT_UNAVAILABLE. */
  function mapError(err: unknown, crashesAtStart: number): IpcError {
    if (err instanceof IpcError) return err;
    if (err instanceof RpcError) {
      const crashed = crashes !== crashesAtStart;
      if (crashed && (err.code === 'INTERNAL' || err.code === 'TIMEOUT')) {
        return unavailable('The summary agent stopped unexpectedly');
      }
      return new IpcError(err.code, err.message, err.retryable);
    }
    return new IpcError(
      'INTERNAL',
      err instanceof Error ? err.message.slice(0, 500) : 'agent error',
    );
  }

  async function buildConfig(): Promise<AgentHostConfig> {
    const tools = await locator.locateAll();
    const claude = tools.claude;
    if (!claude.found || claude.path === null) {
      throw new IpcError('TOOL_MISSING', 'The claude CLI was not found');
    }
    if (!claude.compatible) {
      throw new IpcError('TOOL_MISSING', 'The claude CLI is too old for the summary agent');
    }
    return {
      claudePath: claude.path,
      agentPath: locator.agentPath(),
      home: options.home,
      emptyCwd: await prepareEmptyCwd(options.userData, fs),
      gitPath: tools.git.path,
    };
  }

  function configureOnce(): Promise<void> {
    if (configured !== null) return configured;
    const attempt = (async (): Promise<void> => {
      const crashesAtStart = crashes;
      try {
        const config = await buildConfig();
        const res = await host.request(
          { type: 'configure', requestId: nextId('cfg'), config },
          { timeoutMs: configureTimeoutMs },
        );
        if (res.type === 'error') throw new IpcError(res.error.code, res.error.message);
        if (res.type !== 'configured') throw new IpcError('INTERNAL', 'unexpected configure reply');
      } catch (err) {
        throw mapError(err, crashesAtStart);
      }
    })();
    configured = attempt;
    // A failed configure is retried by the next call.
    attempt.catch(() => {
      if (configured === attempt) configured = null;
    });
    return attempt;
  }

  async function call(
    build: (requestId: string) => AgentHostRequest,
    options: AgentCallOptions = {},
  ): Promise<AgentHostResponse> {
    await configureOnce();
    const crashesAtStart = crashes;
    try {
      return await host.request(build(nextId('req')), {
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      });
    } catch (err) {
      throw mapError(err, crashesAtStart);
    }
  }

  function toSummary(res: AgentHostResponse): AgentSummary {
    if (res.type === 'summary') return res.summary;
    if (res.type === 'error')
      throw new IpcError(res.error.code, res.error.message, res.error.retryable);
    throw new IpcError('INTERNAL', 'unexpected summary reply');
  }

  return {
    ensureConfigured: configureOnce,
    async authStatus(force) {
      const res = await call((requestId) => ({
        type: 'auth_status',
        requestId,
        ...(force === true ? { force: true } : {}),
      }));
      if (res.type === 'auth_result') return res.state;
      if (res.type === 'error')
        throw new IpcError(res.error.code, res.error.message, res.error.retryable);
      throw new IpcError('INTERNAL', 'unexpected auth reply');
    },
    async summarizeWorktree(item, callOptions) {
      return toSummary(
        await call((requestId) => ({ type: 'summary_worktree', requestId, item }), callOptions),
      );
    },
    async summarizeDocker(item, callOptions) {
      return toSummary(
        await call((requestId) => ({ type: 'summary_docker', requestId, item }), callOptions),
      );
    },
    async chatSend(messageId, text) {
      const res = await call((requestId) => ({
        type: 'chat_send',
        requestId,
        messageId,
        text,
      }));
      if (res.type === 'chat_ack') return;
      if (res.type === 'error') {
        throw new IpcError(res.error.code, res.error.message, res.error.retryable);
      }
      throw new IpcError('INTERNAL', 'unexpected chat reply');
    },
    async chatAbort(messageId) {
      const res = await call(() => ({ type: 'chat_abort', messageId }));
      if (res.type === 'chat_ack') return res.active;
      if (res.type === 'error') {
        throw new IpcError(res.error.code, res.error.message, res.error.retryable);
      }
      throw new IpcError('INTERNAL', 'unexpected chat reply');
    },
    onChatEvent(listener) {
      if (host.onEvent === undefined) return () => undefined;
      return host.onEvent((event) => {
        if (event.type === 'chat_event') listener(event.event);
      });
    },
    setChatToolHandler(handler) {
      host.setRequestHandler?.(handler);
    },
    onCrash: (listener) => host.onCrash(listener),
    stop() {
      unsubscribe();
      host.stop();
    },
  };
}
