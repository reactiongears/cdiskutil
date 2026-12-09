import { describe, expect, it, vi } from 'vitest';
import {
  ChatToolRequestSchema,
  CHAT_LIST_ITEMS_MAX,
  CHAT_TEXT_MAX,
  type ChatEvent,
  type ChatToolReply,
  type ChatToolRequest,
  type DockerItem,
  type WorktreeItem,
} from '@shared/contracts';
import { createMemoryPortPair, createRpcEndpoint } from '@node/rpc/port-rpc';
import type { ChatAgent, ChatToolHandler } from '../../agent/agent-host-client';
import { IpcError } from '../../ipc/gateway';
import { registerChatHandlers } from '../../ipc/chat-handlers';
import { ScanRegistry, type RegisteredItem } from '../../scan/scan-registry';
import {
  createUtilityHost,
  type CrashInfo,
  type UtilityHostDeps,
} from '../../utility/utility-host';
import { CHAT_AUTH_COPY, createChatService } from '../chat-service';

const SAFETY = {
  removable: true,
  needsOverride: false,
  needsTypedConfirm: false,
  verdict: 'Review',
  tile: 'stale',
  reasons: ['stale'],
} as const;

function worktree(i: number, sizeBytes: number | null = i * 10): RegisteredItem {
  const realpath = `/Users/me/wt${i}`;
  const item: WorktreeItem = {
    itemId: `wt:${realpath}`,
    path: realpath,
    repo: 'demo',
    branch: `feat/${i}`,
    headSha: 'a'.repeat(40),
    flags: {
      primary: false,
      merged: false,
      dirty: false,
      unpushed: 0,
      detached: false,
      locked: false,
      prunable: false,
      missing: false,
      stale: true,
    },
    dirtyFileCount: 0,
    operationInProgress: null,
    lastTouched: Date.UTC(2026, 0, 2),
    lastTouchedSource: 'head_commit',
    sizeBytes,
    breakdown: [],
    buildDirs: [],
    safety: { ...SAFETY, reasons: [...SAFETY.reasons] },
    ahead: 0,
    behind: 0,
  };
  return {
    kind: 'worktree',
    itemId: item.itemId,
    realpath,
    repoCommonDir: '',
    fingerprint: 'f',
    item,
  };
}

function volume(): RegisteredItem {
  const item: DockerItem = {
    itemId: 'dk:volume:pgdata',
    dockerKind: 'volume',
    dockerId: 'pgdata',
    name: 'pgdata',
    sizeBytes: 5_000,
    inUse: false,
    createdAt: '2026-01-01T00:00:00Z',
    meta: { driver: 'local' },
    safety: { ...SAFETY, reasons: ['database_volume'], needsTypedConfirm: true },
  };
  return {
    kind: 'docker',
    itemId: item.itemId,
    dockerKind: 'volume',
    dockerId: 'pgdata',
    fingerprint: 'pgdata:2026',
    item,
  };
}

class FakeAgent implements ChatAgent {
  sent: { messageId: string; text: string }[] = [];
  aborted: string[] = [];
  handler: ChatToolHandler | null = null;
  private listeners = new Set<(e: ChatEvent) => void>();
  private crashListeners = new Set<(info: CrashInfo) => void>();
  sendError: Error | null = null;
  abortResult = true;

  async chatSend(messageId: string, text: string): Promise<void> {
    if (this.sendError) throw this.sendError;
    this.sent.push({ messageId, text });
  }
  async chatAbort(messageId: string): Promise<boolean> {
    this.aborted.push(messageId);
    return this.abortResult;
  }
  onChatEvent(listener: (e: ChatEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  setChatToolHandler(handler: ChatToolHandler | null): void {
    this.handler = handler;
  }
  onCrash(listener: (info: CrashInfo) => void): () => void {
    this.crashListeners.add(listener);
    return () => this.crashListeners.delete(listener);
  }
  push(event: ChatEvent): void {
    for (const l of [...this.listeners]) l(event);
  }
  crash(): void {
    for (const l of [...this.crashListeners]) {
      l({ name: 'agent-host', reason: 'exit', exitCode: 1, respawned: false });
    }
  }
}

function setup(entries: RegisteredItem[] = [worktree(1), worktree(2), volume()]) {
  const registry = new ScanRegistry();
  registry.replace(entries);
  const agent = new FakeAgent();
  const events: ChatEvent[] = [];
  const create = vi.fn<
    (req: { itemIds: readonly string[]; action: string }) => Promise<{ planId: string }>
  >(async () => ({ planId: 'plan-1' }));
  let n = 0;
  const service = createChatService({
    registry,
    plans: { create } as never,
    agent,
    emit: (e) => events.push(e),
    newMessageId: () => `m${(n += 1)}`,
  });
  return { registry, agent, events, create, service };
}

async function tool(
  service: ReturnType<typeof createChatService>,
  request: ChatToolRequest,
): Promise<ChatToolReply> {
  return service.handleTool(request);
}

describe('chat:send and chat:abort', () => {
  it('sends the text to the agent and returns a messageId', async () => {
    const { service, agent } = setup();
    expect(await service.send('  what is big?  ')).toEqual({ messageId: 'm1' });
    expect(agent.sent).toEqual([{ messageId: 'm1', text: 'what is big?' }]);
  });

  it('rejects empty text and text over 4000 characters', async () => {
    const { service, agent } = setup();
    await expect(service.send('x'.repeat(CHAT_TEXT_MAX + 1))).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
    });
    await expect(service.send('   ')).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(await service.send('x'.repeat(CHAT_TEXT_MAX))).toEqual({ messageId: 'm1' });
    expect(agent.sent).toHaveLength(1);
  });

  it('a second send while one is in flight returns BUSY, until a terminal event arrives', async () => {
    const { service, agent, events } = setup();
    await service.send('one');
    await expect(service.send('two')).rejects.toMatchObject({ code: 'BUSY', retryable: true });
    agent.push({ type: 'message_start', messageId: 'm1' });
    agent.push({ type: 'text_delta', messageId: 'm1', text: 'hi' });
    await expect(service.send('two')).rejects.toMatchObject({ code: 'BUSY' });
    agent.push({ type: 'done', messageId: 'm1' });
    expect(events.map((e) => e.type)).toEqual(['message_start', 'text_delta', 'done']);
    expect(await service.send('two')).toEqual({ messageId: 'm2' });
  });

  it('drops events of other messages and events after the terminal one', async () => {
    const { service, agent, events } = setup();
    await service.send('one');
    agent.push({ type: 'text_delta', messageId: 'other', text: 'x' });
    agent.push({ type: 'error', messageId: 'm1', error: { code: 'INTERNAL', message: 'x' } });
    agent.push({ type: 'text_delta', messageId: 'm1', text: 'late' });
    expect(events.map((e) => e.type)).toEqual(['error']);
  });

  it('abort asks the agent for the running message only', async () => {
    const { service, agent } = setup();
    expect(await service.abort('m1')).toEqual({ aborted: false });
    await service.send('one');
    expect(await service.abort('nope')).toEqual({ aborted: false });
    expect(await service.abort('m1')).toEqual({ aborted: true });
    expect(agent.aborted).toEqual(['m1']);
    // The agent's done event frees the slot.
    agent.push({ type: 'done', messageId: 'm1' });
    expect(await service.send('again')).toEqual({ messageId: 'm2' });
  });

  it('a send the agent refuses becomes message_start + error events and frees the slot', async () => {
    const { service, agent, events } = setup();
    agent.sendError = new IpcError('AUTH_REQUIRED', 'Claude sign-in required');
    expect(await service.send('hi')).toEqual({ messageId: 'm1' });
    expect(events).toEqual([
      { type: 'message_start', messageId: 'm1' },
      { type: 'error', messageId: 'm1', error: { code: 'AUTH_REQUIRED', message: CHAT_AUTH_COPY } },
    ]);
    agent.sendError = null;
    expect(await service.send('hi again')).toEqual({ messageId: 'm2' });
  });

  it('a crashed agent ends the running message with AGENT_UNAVAILABLE', async () => {
    const { service, agent, events } = setup();
    await service.send('hi');
    agent.push({ type: 'message_start', messageId: 'm1' });
    agent.crash();
    expect(events.map((e) => e.type)).toEqual(['message_start', 'error']);
    expect(events[1]).toMatchObject({ error: { code: 'AGENT_UNAVAILABLE' } });
    expect(await service.send('again')).toEqual({ messageId: 'm2' });
  });

  it('gives up on a message that never ends', async () => {
    vi.useFakeTimers();
    try {
      const registry = new ScanRegistry();
      const agent = new FakeAgent();
      const events: ChatEvent[] = [];
      const service = createChatService({
        registry,
        plans: { create: vi.fn() } as never,
        agent,
        emit: (e) => events.push(e),
        newMessageId: () => 'm1',
        messageTimeoutMs: 1000,
      });
      await service.send('hi');
      await vi.advanceTimersByTimeAsync(1001);
      expect(events.at(-1)).toMatchObject({ type: 'error', error: { code: 'TIMEOUT' } });
      expect(agent.aborted).toEqual(['m1']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('registers the two handlers with the gateway', async () => {
    const { service } = setup();
    const handlers = new Map<string, (args: never) => unknown>();
    registerChatHandlers(
      { registerHandler: (channel, handler) => void handlers.set(channel, handler as never) },
      { chat: service },
    );
    expect([...handlers.keys()].sort()).toEqual(['chat:abort', 'chat:send']);
    expect(await handlers.get('chat:send')?.({ text: 'hi' } as never)).toEqual({ messageId: 'm1' });
    expect(await handlers.get('chat:abort')?.({ messageId: 'zz' } as never)).toEqual({
      aborted: false,
    });
  });
});

describe('chat tools', () => {
  it('wires the tool handler into the agent client', async () => {
    const { agent, service } = setup();
    await service.send('hi');
    const res = await agent.handler?.(
      { type: 'chat_tool_list_items', messageId: 'm1' },
      { signal: new AbortController().signal },
    );
    expect(res).toMatchObject({ type: 'chat_tool_reply', ok: true });
    service.dispose();
    expect(agent.handler).toBeNull();
  });

  it('refuses tool calls for a message that is not running', async () => {
    const { service } = setup();
    expect(await tool(service, { type: 'chat_tool_list_items', messageId: 'm1' })).toMatchObject({
      ok: false,
    });
    await service.send('hi');
    expect(await tool(service, { type: 'chat_tool_list_items', messageId: 'm9' })).toMatchObject({
      ok: false,
    });
  });

  it('list_items: largest first, capped at 200 with a truncation count', async () => {
    const many = Array.from({ length: 250 }, (_, i) => worktree(i + 1));
    const { service } = setup([...many, volume(), worktree(999, null)]);
    await service.send('hi');
    const all = await tool(service, { type: 'chat_tool_list_items', messageId: 'm1' });
    expect(all.ok).toBe(true);
    const body = JSON.parse(all.text) as {
      total: number;
      shown: number;
      omitted: number;
      items: { itemId: string; sizeBytes: number | null }[];
    };
    expect(body).toMatchObject({ total: 252, shown: CHAT_LIST_ITEMS_MAX, omitted: 52 });
    expect(body.items).toHaveLength(CHAT_LIST_ITEMS_MAX);
    expect(body.items[0]).toMatchObject({ itemId: 'dk:volume:pgdata', sizeBytes: 5000 });
    expect(body.items[1]).toMatchObject({ itemId: 'wt:/Users/me/wt250', sizeBytes: 2500 });
    const sizes = body.items.map((i) => i.sizeBytes ?? -1);
    expect(sizes).toEqual([...sizes].sort((a, b) => b - a));
    // Paths and scan internals stay out of the list view.
    expect(all.text).not.toContain('"path"');

    const docker = await tool(service, {
      type: 'chat_tool_list_items',
      messageId: 'm1',
      kind: 'docker',
    });
    expect(JSON.parse(docker.text)).toMatchObject({ total: 1, omitted: 0 });
  });

  it('get_item_details: details for a known item, an error for an unknown one', async () => {
    const { service } = setup();
    await service.send('hi');
    const wt = await tool(service, {
      type: 'chat_tool_get_item_details',
      messageId: 'm1',
      itemId: 'wt:/Users/me/wt1',
    });
    expect(wt.ok).toBe(true);
    expect(JSON.parse(wt.text)).toMatchObject({ kind: 'worktree', branch: 'feat/1' });
    const dk = await tool(service, {
      type: 'chat_tool_get_item_details',
      messageId: 'm1',
      itemId: 'dk:volume:pgdata',
    });
    expect(JSON.parse(dk.text)).toMatchObject({ kind: 'docker_volume', name: 'pgdata' });
    expect(
      await tool(service, {
        type: 'chat_tool_get_item_details',
        messageId: 'm1',
        itemId: 'wt:/Users/me/missing',
      }),
    ).toMatchObject({ ok: false });
  });

  it('plan_cleanup: an unknown ItemId is an error and plan:create never runs', async () => {
    const { service, create } = setup();
    await service.send('hi');
    const res = await tool(service, {
      type: 'chat_tool_plan_cleanup',
      messageId: 'm1',
      itemIds: ['wt:/Users/me/wt1', 'wt:/Users/me/ghost'],
      action: 'remove',
    });
    expect(res.ok).toBe(false);
    expect(res.planId).toBeUndefined();
    expect(create).not.toHaveBeenCalled();
  });

  it('plan_cleanup: existing ids create a plan and the reply carries only the planId', async () => {
    const { service, create } = setup();
    await service.send('hi');
    const res = await tool(service, {
      type: 'chat_tool_plan_cleanup',
      messageId: 'm1',
      itemIds: ['wt:/Users/me/wt1', 'dk:volume:pgdata'],
      action: 'remove_with_branch',
    });
    expect(res).toMatchObject({ ok: true, planId: 'plan-1' });
    expect(create).toHaveBeenCalledWith({
      itemIds: ['wt:/Users/me/wt1', 'dk:volume:pgdata'],
      action: 'remove_with_branch',
    });
    expect(res.text).toContain('nothing has been deleted');
  });

  it('plan_cleanup: plan:create failures come back as tool errors without internals', async () => {
    const { service, create } = setup();
    create.mockRejectedValueOnce(new IpcError('BUSY', 'A scan or cleanup is running.', true));
    await service.send('hi');
    const busy = await tool(service, {
      type: 'chat_tool_plan_cleanup',
      messageId: 'm1',
      itemIds: ['wt:/Users/me/wt1'],
      action: 'remove',
    });
    expect(busy).toMatchObject({ ok: false, text: 'error: A scan or cleanup is running.' });
    create.mockRejectedValueOnce(new Error('/secret/path exploded'));
    const other = await tool(service, {
      type: 'chat_tool_plan_cleanup',
      messageId: 'm1',
      itemIds: ['wt:/Users/me/wt1'],
      action: 'remove',
    });
    expect(other.ok).toBe(false);
    expect(other.text).not.toContain('secret');
  });
});

describe('UtilityHost child requests', () => {
  it('answers requests the child sends to main through the handler', async () => {
    const pair = createMemoryPortPair();
    const deps: UtilityHostDeps = {
      fork: () => ({ postMessage: () => undefined, kill: () => true, onExit: () => undefined }),
      createChannel: () => ({ port1: pair[0], port2: pair[1] }),
    };
    const host = createUtilityHost<never, never, unknown, ChatToolRequest>({
      name: 'test',
      entryPath: '/x',
      deps,
      responseSchema: ChatToolRequestSchema as never,
      eventSchema: ChatToolRequestSchema as never,
      childRequestSchema: ChatToolRequestSchema,
    });
    const child = createRpcEndpoint<never, ChatToolReply, never, ChatToolRequest>({
      port: pair[1],
      responseSchema: {
        parse: (v: unknown) => v,
        safeParse: (v: unknown) => ({ success: true, data: v }),
      } as never,
    });
    try {
      host.start();
      const req: ChatToolRequest = { type: 'chat_tool_list_items', messageId: 'm1' };
      // No handler yet: the child's request fails instead of hanging.
      await expect(child.request(req)).rejects.toMatchObject({ code: 'INTERNAL' });
      host.setRequestHandler(async (payload) => ({
        type: 'chat_tool_reply',
        ok: true,
        text: payload.type,
      }));
      await expect(child.request(req)).resolves.toEqual({
        type: 'chat_tool_reply',
        ok: true,
        text: 'chat_tool_list_items',
      });
    } finally {
      host.stop();
      child.close();
    }
  });
});
