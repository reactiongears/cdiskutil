// Chat service (spec 5.1, 5.3): what chat:send and chat:abort do, and the answers to the agent
// host's chat tool calls.
//
// One message runs at a time (a second chat:send answers BUSY). The agent host streams ChatEvents
// back; they are forwarded to the renderer when they belong to the running message. The tool
// calls the chat session makes (list_items, get_item_details, plan_cleanup) are answered here
// from the scan registry and the plan registry. plan_cleanup only calls plan:create; nothing in
// this module deletes, executes or confirms anything.
//
// Never imports src/main/cleanup/** or src/main/plan/confirmation.ts (lint rule).
import {
  CHAT_LIST_ITEMS_MAX,
  CHAT_TEXT_MAX,
  ItemIdSchema,
  type ChatEvent,
  type ChatToolReply,
  type ChatToolRequest,
  type ErrorCode,
} from '@shared/contracts';
import type { ChatAgent } from '../agent/agent-host-client';
import { IpcError } from '../ipc/gateway';
import type { PlanRegistry } from '../plan/plan-registry';
import type { RegisteredItem, ScanRegistry } from '../scan/scan-registry';

/** Longest a message may run before main gives up on the agent (the host stops at 5 minutes). */
export const CHAT_MESSAGE_TIMEOUT_MS = 330_000;
export const CHAT_AUTH_COPY = 'Sign in to Claude to use chat: run `claude` in Terminal and log in.';

export interface ChatServiceOptions {
  registry: Pick<ScanRegistry, 'get' | 'list'>;
  plans: Pick<PlanRegistry, 'create'>;
  agent: ChatAgent;
  /** Pushes one event to the renderer (chat:event). */
  emit(event: ChatEvent): void;
  newMessageId?: () => string;
  messageTimeoutMs?: number;
}

export interface ChatService {
  send(text: string): Promise<{ messageId: string }>;
  abort(messageId: string): Promise<{ aborted: boolean }>;
  /** Answers one tool call of the chat session. Never throws. */
  handleTool(request: ChatToolRequest): Promise<ChatToolReply>;
  dispose(): void;
}

// ---------------------------------------------------------------------------------------
// Item views (what the model sees; the agent host wraps it as untrusted data)

function iso(ms: number): string | null {
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null;
}

function itemName(entry: RegisteredItem): string {
  return entry.kind === 'worktree'
    ? `${entry.item.repo}:${entry.item.branch ?? 'detached'}`
    : entry.item.name;
}

function summaryRow(entry: RegisteredItem): Record<string, unknown> {
  const safety = entry.item.safety;
  return {
    itemId: entry.itemId,
    kind: entry.kind === 'worktree' ? 'worktree' : `docker_${entry.dockerKind}`,
    name: itemName(entry),
    sizeBytes: entry.item.sizeBytes,
    verdict: safety.verdict,
    tile: safety.tile,
    removable: safety.removable,
  };
}

function detailView(entry: RegisteredItem): Record<string, unknown> {
  const safety = {
    verdict: entry.item.safety.verdict,
    tile: entry.item.safety.tile,
    removable: entry.item.safety.removable,
    needsOverride: entry.item.safety.needsOverride,
    needsTypedConfirm: entry.item.safety.needsTypedConfirm,
    reasons: entry.item.safety.reasons,
  };
  if (entry.kind === 'worktree') {
    const item = entry.item;
    return {
      itemId: entry.itemId,
      kind: 'worktree',
      path: item.path,
      repo: item.repo,
      branch: item.branch,
      headSha: item.headSha,
      flags: item.flags,
      dirtyFileCount: item.dirtyFileCount,
      operationInProgress: item.operationInProgress,
      lastTouched: iso(item.lastTouched),
      lastTouchedSource: item.lastTouchedSource,
      sizeBytes: item.sizeBytes,
      largestPaths: item.breakdown.slice(0, 10),
      buildDirs: item.buildDirs.slice(0, 20),
      ahead: item.ahead,
      behind: item.behind,
      safety,
    };
  }
  const item = entry.item;
  return {
    itemId: entry.itemId,
    kind: `docker_${entry.dockerKind}`,
    name: item.name,
    sizeBytes: item.sizeBytes,
    inUse: item.inUse,
    createdAt: item.createdAt,
    meta: item.meta,
    safety,
  };
}

function bySizeDesc(a: RegisteredItem, b: RegisteredItem): number {
  const sa = a.item.sizeBytes;
  const sb = b.item.sizeBytes;
  if (sa === null && sb === null) return a.itemId < b.itemId ? -1 : 1;
  if (sa === null) return 1;
  if (sb === null) return -1;
  return sb - sa || (a.itemId < b.itemId ? -1 : 1);
}

function reply(ok: boolean, text: string, planId?: string): ChatToolReply {
  return { type: 'chat_tool_reply', ok, text, ...(planId === undefined ? {} : { planId }) };
}

function errorText(err: unknown): string {
  if (err instanceof IpcError) return `error: ${err.message}`;
  return 'error: the plan could not be built';
}

// ---------------------------------------------------------------------------------------

export function createChatService(options: ChatServiceOptions): ChatService {
  const { registry, plans, agent } = options;
  const newMessageId = options.newMessageId ?? (() => crypto.randomUUID());
  const timeoutMs = options.messageTimeoutMs ?? CHAT_MESSAGE_TIMEOUT_MS;

  let inFlight: {
    messageId: string;
    started: boolean;
    timer: ReturnType<typeof setTimeout>;
  } | null = null;

  function emit(event: ChatEvent): void {
    try {
      options.emit(event);
    } catch {
      // A failing sink must not break the service.
    }
  }

  function clear(messageId: string): void {
    if (inFlight?.messageId !== messageId) return;
    clearTimeout(inFlight.timer);
    inFlight = null;
  }

  /** Ends the running message with an error event (message_start first when it never began). */
  function failInFlight(messageId: string, code: ErrorCode, message: string): void {
    const current = inFlight;
    if (current?.messageId !== messageId) return;
    clear(messageId);
    if (!current.started) emit({ type: 'message_start', messageId });
    emit({ type: 'error', messageId, error: { code, message: message.slice(0, 1000) } });
  }

  const unsubscribeEvents = agent.onChatEvent((event) => {
    const current = inFlight;
    if (current === null || event.messageId !== current.messageId) return;
    if (event.type === 'message_start') current.started = true;
    if (event.type === 'done' || event.type === 'error') clear(event.messageId);
    emit(event);
  });

  const unsubscribeCrash = agent.onCrash(() => {
    if (inFlight !== null) {
      failInFlight(inFlight.messageId, 'AGENT_UNAVAILABLE', 'The chat agent stopped unexpectedly');
    }
  });

  agent.setChatToolHandler((request) => handleTool(request));

  async function send(text: string): Promise<{ messageId: string }> {
    if (typeof text !== 'string' || text.trim().length === 0) {
      throw new IpcError('VALIDATION_FAILED', 'Write a message first');
    }
    if (text.length > CHAT_TEXT_MAX) {
      throw new IpcError(
        'VALIDATION_FAILED',
        `Messages are limited to ${CHAT_TEXT_MAX} characters`,
      );
    }
    if (inFlight !== null) {
      throw new IpcError('BUSY', 'Claude is still answering the last message', true);
    }
    const messageId = newMessageId();
    const timer = setTimeout(() => {
      const stuck = inFlight?.messageId === messageId;
      failInFlight(messageId, 'TIMEOUT', 'The chat took too long');
      if (stuck) agent.chatAbort(messageId).catch(() => undefined);
    }, timeoutMs);
    timer.unref?.();
    // Set before the request: the agent's first events can arrive before the ack does.
    inFlight = { messageId, started: false, timer };
    try {
      await agent.chatSend(messageId, text.trim());
    } catch (err) {
      const code = (err as { code?: unknown } | null)?.code;
      const asCode: ErrorCode =
        typeof code === 'string' ? (code as ErrorCode) : 'AGENT_UNAVAILABLE';
      failInFlight(
        messageId,
        asCode,
        asCode === 'AUTH_REQUIRED'
          ? CHAT_AUTH_COPY
          : err instanceof Error
            ? err.message
            : 'The chat agent is not available',
      );
    }
    return { messageId };
  }

  async function abort(messageId: string): Promise<{ aborted: boolean }> {
    if (inFlight?.messageId !== messageId) return { aborted: false };
    try {
      return { aborted: await agent.chatAbort(messageId) };
    } catch {
      failInFlight(messageId, 'AGENT_UNAVAILABLE', 'The chat agent is not available');
      return { aborted: true };
    }
  }

  async function handleTool(request: ChatToolRequest): Promise<ChatToolReply> {
    if (inFlight?.messageId !== request.messageId) {
      return reply(false, 'error: there is no active chat message');
    }
    switch (request.type) {
      case 'chat_tool_list_items': {
        const entries = registry
          .list()
          .filter((e) => request.kind === undefined || e.kind === request.kind)
          .sort(bySizeDesc);
        const shown = entries.slice(0, CHAT_LIST_ITEMS_MAX);
        return reply(
          true,
          JSON.stringify({
            total: entries.length,
            shown: shown.length,
            omitted: entries.length - shown.length,
            items: shown.map(summaryRow),
          }),
        );
      }
      case 'chat_tool_get_item_details': {
        const entry = registry.get(request.itemId);
        if (entry === undefined)
          return reply(false, 'error: that itemId is not in the latest scan');
        return reply(true, JSON.stringify(detailView(entry)));
      }
      case 'chat_tool_plan_cleanup': {
        // Every id must exist in the latest scan before plan:create runs; one unknown id fails it all.
        const unknown = request.itemIds.filter(
          (id) => !ItemIdSchema.safeParse(id).success || registry.get(id) === undefined,
        );
        if (unknown.length > 0) {
          return reply(
            false,
            `error: ${unknown.length} itemId(s) are not in the latest scan; no plan was created`,
          );
        }
        try {
          const { planId } = await plans.create({
            itemIds: request.itemIds,
            action: request.action,
          });
          return reply(
            true,
            'A plan was created. The user will review it and confirm it in the app; nothing has been deleted.',
            planId,
          );
        } catch (err) {
          return reply(false, errorText(err));
        }
      }
    }
  }

  return {
    send,
    abort,
    handleTool: async (request) => {
      try {
        return await handleTool(request);
      } catch {
        return reply(false, 'error: the app could not answer');
      }
    },
    dispose() {
      unsubscribeEvents();
      unsubscribeCrash();
      agent.setChatToolHandler(null);
      if (inFlight !== null) clearTimeout(inFlight.timer);
      inFlight = null;
    },
  };
}
