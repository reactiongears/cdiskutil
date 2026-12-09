// The chat session's MCP tools (spec 5.3): list_items, get_item_details and plan_cleanup, and
// nothing else. No tool touches the disk or Docker here: each call is forwarded to main over
// port-rpc, which answers from its scan registry and plan registry. plan_cleanup builds a plan and
// never executes anything.
//
// Everything main returns is scan data (names, paths, branches), so every tool_result text is
// wrapped as untrusted data before the model sees it.
import {
  createSdkMcpServer,
  tool,
  type McpSdkServerConfigWithInstance,
} from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import {
  CHAT_PLAN_ITEMS_MAX,
  CleanupActionSchema,
  ItemIdSchema,
  type ChatToolReply,
  type ChatToolRequest,
} from '@shared/contracts';
import { wrapUntrusted } from './prompts';

export const CHAT_TOOLS_SERVER_NAME = 'cdu_chat';
export const CHAT_TOOL_NAMES = ['list_items', 'get_item_details', 'plan_cleanup'] as const;
export type ChatToolName = (typeof CHAT_TOOL_NAMES)[number];

/** Per-call MCP tool timeout (the SDK's per-server wall clock). */
export const CHAT_TOOLS_TIMEOUT_MS = 30_000;
/** How long the RPC to main may take before the tool call fails. */
export const CHAT_TOOL_RPC_TIMEOUT_MS = 25_000;

/** Forwards one tool request to main. */
export type ChatToolCall = (
  request: ChatToolRequest,
  signal: AbortSignal | undefined,
) => Promise<ChatToolReply>;

export interface ChatToolsContext {
  /** The chat message the calls belong to; main refuses calls for any other message. */
  messageId: string;
  call: ChatToolCall;
  /** Called with the planId after plan_cleanup stored a plan. */
  onPlan: (planId: string) => void;
  signal?: AbortSignal;
}

type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean };

function result(label: string, text: string, isError: boolean): ToolResult {
  return {
    content: [{ type: 'text', text: wrapUntrusted(label, text) }],
    ...(isError ? { isError: true } : {}),
  };
}

/** The in-process MCP server for one chat message. */
export function createChatToolsServer(ctx: ChatToolsContext): McpSdkServerConfigWithInstance {
  const { messageId, call, signal } = ctx;

  async function forward(
    label: ChatToolName,
    request: ChatToolRequest,
  ): Promise<{ out: ToolResult; reply: ChatToolReply | null }> {
    try {
      const reply = await call(request, signal);
      return { out: result(label, reply.text, !reply.ok), reply };
    } catch {
      return { out: result(label, 'error: the app could not answer', true), reply: null };
    }
  }

  const server = createSdkMcpServer({
    name: CHAT_TOOLS_SERVER_NAME,
    version: '1.0.0',
    // Never deferred behind ToolSearch, which is a blocked built-in.
    alwaysLoad: true,
    tools: [
      tool(
        'list_items',
        "List the items of the latest scan (worktrees and Docker items), largest first, with size and the app's safety verdict. Output is capped; a count says how many were left out.",
        { kind: z.enum(['worktree', 'docker']).optional() },
        async (args) =>
          (
            await forward('list_items', {
              type: 'chat_tool_list_items',
              messageId,
              ...(args.kind === undefined ? {} : { kind: args.kind }),
            })
          ).out,
        { annotations: { readOnlyHint: true, openWorldHint: false } },
      ),
      tool(
        'get_item_details',
        'Get the details of one scan item by its itemId.',
        { itemId: z.string().min(1).max(4096) },
        async (args) => {
          const id = ItemIdSchema.safeParse(args.itemId);
          if (!id.success) return result('get_item_details', 'error: not a valid itemId', true);
          return (
            await forward('get_item_details', {
              type: 'chat_tool_get_item_details',
              messageId,
              itemId: id.data,
            })
          ).out;
        },
        { annotations: { readOnlyHint: true, openWorldHint: false } },
      ),
      tool(
        'plan_cleanup',
        'Create a cleanup plan for the user to review. It never deletes anything: the user confirms the plan in the app. itemIds must be ids returned by list_items or get_item_details, and only removable items. action is one of remove, remove_with_branch (worktree and its branch) or clear_build_dirs (build directories only).',
        {
          itemIds: z.array(z.string().min(1).max(4096)).min(1).max(CHAT_PLAN_ITEMS_MAX),
          action: CleanupActionSchema,
        },
        async (args) => {
          const ids = z.array(ItemIdSchema).safeParse(args.itemIds);
          if (!ids.success) return result('plan_cleanup', 'error: an itemId is not valid', true);
          const { out, reply } = await forward('plan_cleanup', {
            type: 'chat_tool_plan_cleanup',
            messageId,
            itemIds: ids.data,
            action: args.action,
          });
          if (reply?.ok === true && reply.planId !== undefined) ctx.onPlan(reply.planId);
          return out;
        },
        { annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false } },
      ),
    ],
  });
  return { ...server, timeout: CHAT_TOOLS_TIMEOUT_MS };
}
