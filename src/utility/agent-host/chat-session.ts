// The chat session (spec 5.3): one hardened SDK query per chat message, with only the three
// plan-only chat tools (list_items, get_item_details, plan_cleanup) and no file tools. SDK
// messages are turned into ChatEvents that all carry the message's id:
//   message_start, then text_delta / tool_use / tool_result / plan as they happen, then exactly
//   one of done or error. An abort ends the message with done; a failure ends it with error.
//
// The session never executes anything and never reaches the disk: tool calls are forwarded to
// main (ChatToolCall). Earlier turns are kept in memory (a few, capped) and passed as context.
import type { Options, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import type { AppError, ChatEvent } from '@shared/contracts';
import { createChatToolsServer, CHAT_TOOLS_SERVER_NAME, type ChatToolCall } from './chat-tools';
import { buildChatPrompt, type ChatTurn } from './prompts';
import { buildHardenedOptions } from './sdk-options';
import {
  AUTH_ERRORS,
  checkInit,
  SESSION_TIMEOUT_MS,
  type AgentSessions,
  type InitReport,
  type QueryLike,
} from './sessions';

/** Exchanges kept as context, and the size cap of each side of one exchange. */
export const CHAT_HISTORY_TURNS = 6;
export const CHAT_HISTORY_TEXT_MAX = 2000;
/** Largest text a single text_delta event may carry (contract cap is 65536). */
const DELTA_MAX = 60_000;
const ASSISTANT_TEXT_MAX = 20_000;

export const CHAT_AUTH_COPY = 'Sign in to Claude to use chat: run `claude` in Terminal and log in.';

export interface ChatRunParams {
  messageId: string;
  text: string;
  history: readonly ChatTurn[];
  /** The user's abort (chat:abort). */
  signal: AbortSignal;
  emit(event: ChatEvent): void;
  call: ChatToolCall;
}

export interface ChatRunResult {
  outcome: 'done' | 'aborted' | 'error';
  /** The assistant's text, for the history (empty unless outcome is done). */
  assistantText: string;
}

const MCP_PREFIX = `mcp__${CHAT_TOOLS_SERVER_NAME}__`;
const ABORTED = Symbol('aborted');

function appError(code: AppError['code'], message: string, retryable?: boolean): AppError {
  return { code, message, ...(retryable === undefined ? {} : { retryable }) };
}

/** Runs one chat message to its end. Never throws; emits exactly one terminal event. */
export async function runChatSession(
  sessions: AgentSessions,
  params: ChatRunParams,
): Promise<ChatRunResult> {
  const { messageId } = params;
  let terminal = false;
  const emit = (event: ChatEvent): void => {
    if (terminal) return;
    if (event.type === 'done' || event.type === 'error') terminal = true;
    try {
      params.emit(event);
    } catch {
      // A throwing sink must not break the session.
    }
  };
  const fail = (error: AppError): ChatRunResult => {
    emit({ type: 'error', messageId, error });
    return { outcome: 'error', assistantText: '' };
  };
  const stopped = (): ChatRunResult => {
    emit({ type: 'done', messageId });
    return { outcome: 'aborted', assistantText: '' };
  };

  emit({ type: 'message_start', messageId });

  const prepared = sessions.prepareChat();
  if (!prepared.ok) {
    return fail(
      prepared.error.code === 'AUTH_REQUIRED'
        ? appError('AUTH_REQUIRED', CHAT_AUTH_COPY)
        : prepared.error,
    );
  }
  const { config, deps } = prepared;
  if (params.signal.aborted) return stopped();
  try {
    await deps.checkEmptyCwd(config.emptyCwd);
  } catch {
    return fail(
      appError('AGENT_UNAVAILABLE', 'agent working directory is not an empty private dir'),
    );
  }

  const controller = new AbortController();
  const onAbort = (): void => controller.abort();
  params.signal.addEventListener('abort', onAbort, { once: true });
  // An abort that arrived while the cwd was being checked.
  if (params.signal.aborted) controller.abort();
  const timer = setTimeout(() => controller.abort(), SESSION_TIMEOUT_MS.chat);
  timer.unref?.();
  const aborted = new Promise<typeof ABORTED>((resolve) => {
    controller.signal.addEventListener('abort', () => resolve(ABORTED), { once: true });
  });

  let q: QueryLike | null = null;
  // One object, so TypeScript does not narrow what the message handler assigns.
  const st = {
    init: null as InitReport | null,
    resultSeen: false,
    resultOk: false,
    authFailed: false,
    refused: null as string | null,
    assistantText: '',
  };
  const streamed = new Set<string>();

  const addText = (text: string): void => {
    if (text.length === 0) return;
    if (st.assistantText.length < ASSISTANT_TEXT_MAX) {
      st.assistantText = (st.assistantText + text).slice(0, ASSISTANT_TEXT_MAX);
    }
    emit({ type: 'text_delta', messageId, text: text.slice(0, DELTA_MAX) });
  };

  /** Handles one SDK message; false ends the read loop. */
  const handle = (msg: SDKMessage): boolean => {
    switch (msg.type) {
      case 'system':
        if (msg.subtype === 'init') {
          const report: InitReport = {
            tools: [...msg.tools],
            mcpServers: msg.mcp_servers.map((s) => ({ ...s })),
            permissionMode: msg.permissionMode,
            claudeCodeVersion: msg.claude_code_version,
          };
          st.init = report;
          st.refused = checkInit('chat', report);
          if (st.refused !== null) return false;
        }
        return true;
      case 'stream_event': {
        if (msg.parent_tool_use_id !== null) return true;
        const e = msg.event;
        if (e.type === 'message_start') streamed.add(e.message.id);
        else if (e.type === 'content_block_delta' && e.delta.type === 'text_delta') {
          addText(e.delta.text);
        }
        return true;
      }
      case 'assistant': {
        if (msg.error !== undefined && AUTH_ERRORS.has(msg.error)) st.authFailed = true;
        if (msg.parent_tool_use_id !== null) return true;
        for (const block of msg.message.content) {
          if (block.type === 'text') {
            if (!streamed.has(msg.message.id)) addText(block.text);
          } else if (block.type === 'tool_use') {
            const name = block.name.startsWith(MCP_PREFIX)
              ? block.name.slice(MCP_PREFIX.length)
              : block.name;
            emit({
              type: 'tool_use',
              messageId,
              toolUseId: block.id.slice(0, 128),
              name: name.slice(0, 128),
            });
          }
        }
        return true;
      }
      case 'user': {
        const content = msg.message.content;
        if (typeof content === 'string') return true;
        for (const block of content) {
          if (block.type === 'tool_result') {
            emit({
              type: 'tool_result',
              messageId,
              toolUseId: block.tool_use_id.slice(0, 128),
              ok: block.is_error !== true,
            });
          }
        }
        return true;
      }
      case 'result':
        st.resultSeen = true;
        st.resultOk = msg.subtype === 'success' && !msg.is_error;
        return false;
      default:
        return true;
    }
  };

  const abortedOutcome = (): ChatRunResult =>
    params.signal.aborted ? stopped() : fail(appError('TIMEOUT', 'The chat took too long', true));

  try {
    let options: Options;
    try {
      const chatToolsServer = createChatToolsServer({
        messageId,
        call: params.call,
        onPlan: (planId) => emit({ type: 'plan', messageId, planId: planId.slice(0, 128) }),
        signal: controller.signal,
      });
      options = buildHardenedOptions({
        sessionType: 'chat',
        claudePath: config.claudePath,
        agentPath: config.agentPath,
        home: config.home,
        user: deps.username(),
        cwd: config.emptyCwd,
        abortController: controller,
        chatToolsServer,
      });
    } catch (e) {
      return fail(
        appError('VALIDATION_FAILED', e instanceof Error ? e.message : 'invalid session'),
      );
    }

    q = deps.query({ prompt: buildChatPrompt(params.text, params.history), options });
    const iterator = q[Symbol.asyncIterator]();
    while (!controller.signal.aborted) {
      const next = iterator.next();
      next.catch(() => undefined);
      const step = await Promise.race([next, aborted]);
      if (step === ABORTED || step.done === true) break;
      if (!handle(step.value)) break;
    }

    if (st.authFailed) {
      sessions.markSignedOut();
      return fail(appError('AUTH_REQUIRED', CHAT_AUTH_COPY));
    }
    if (st.refused !== null) {
      return fail(appError('AGENT_UNAVAILABLE', `agent refused: ${st.refused}`));
    }
    if (controller.signal.aborted && !st.resultSeen) return abortedOutcome();
    if (st.init === null) {
      return fail(appError('AGENT_UNAVAILABLE', 'agent did not report its tools'));
    }
    if (!st.resultSeen) {
      return fail(appError('AGENT_UNAVAILABLE', 'agent ended without a result', true));
    }
    if (!st.resultOk) {
      return fail(appError('INTERNAL', 'The chat could not finish this reply', true));
    }
    emit({ type: 'done', messageId });
    return { outcome: 'done', assistantText: st.assistantText };
  } catch (e) {
    if (controller.signal.aborted) return abortedOutcome();
    return fail(
      appError(
        'AGENT_UNAVAILABLE',
        e instanceof Error ? e.message.slice(0, 300) : 'agent failed',
        true,
      ),
    );
  } finally {
    clearTimeout(timer);
    params.signal.removeEventListener('abort', onAbort);
    controller.abort();
    try {
      q?.close?.();
    } catch {
      // already closed
    }
  }
}

// ---------------------------------------------------------------------------------------
// One message at a time

export interface ChatManagerOptions {
  sessions: AgentSessions;
  emit(event: ChatEvent): void;
  call: ChatToolCall;
}

function clip(text: string): string {
  return text.length > CHAT_HISTORY_TEXT_MAX ? `${text.slice(0, CHAT_HISTORY_TEXT_MAX)}...` : text;
}

/** Runs chat messages one at a time and keeps the short history between them. */
export class ChatManager {
  private active: { messageId: string; controller: AbortController } | null = null;
  private readonly history: ChatTurn[] = [];

  constructor(private readonly options: ChatManagerOptions) {}

  get activeMessageId(): string | null {
    return this.active?.messageId ?? null;
  }

  /** Starts a message in the background; BUSY while another one runs. */
  start(messageId: string, text: string): { ok: true } | { ok: false; error: AppError } {
    if (this.active !== null) {
      return { ok: false, error: appError('BUSY', 'A chat message is already running', true) };
    }
    const controller = new AbortController();
    this.active = { messageId, controller };
    void runChatSession(this.options.sessions, {
      messageId,
      text,
      history: [...this.history],
      signal: controller.signal,
      emit: this.options.emit,
      call: this.options.call,
    })
      .then((result) => {
        if (result.outcome === 'done') {
          this.history.push({ user: clip(text), assistant: clip(result.assistantText) });
          while (this.history.length > CHAT_HISTORY_TURNS) this.history.shift();
        }
      })
      .catch(() => undefined)
      .finally(() => {
        if (this.active?.controller === controller) this.active = null;
      });
    return { ok: true };
  }

  /** True when a message with that id was running and has been told to stop. */
  abort(messageId: string): boolean {
    if (this.active === null || this.active.messageId !== messageId) return false;
    this.active.controller.abort();
    return true;
  }

  dispose(): void {
    this.active?.controller.abort();
  }
}
