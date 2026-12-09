import { z } from 'zod';
import { ChatEventSchema, ChatSendArgsSchema } from '../chat';
import { AppErrorSchema } from '../errors';
import { ItemIdSchema } from '../ids';
import { AuthStatusSchema } from '../ipc';
import { CleanupActionSchema } from '../plan';
import { DockerItemSchema, WorktreeItemSchema } from '../scan';

const RequestId = z.string().min(1).max(128);
const Nonce = z.string().min(1).max(64);
const AbsPath = z.string().min(1).max(4096);

/**
 * What main hands the agent host once, before any session (spec 5.3, 5.4). Paths are absolute;
 * `agentPath` is ToolLocator's fixed PATH. The agent env is exactly { PATH: agentPath, HOME: home }.
 * `emptyCwd` is <userData>/agent-empty-cwd (0700, created and kept empty by main).
 */
export const AgentHostConfigSchema = z.strictObject({
  claudePath: AbsPath,
  agentPath: z.string().min(1).max(8192),
  home: AbsPath,
  emptyCwd: AbsPath,
  gitPath: AbsPath.nullable(),
});
export type AgentHostConfig = z.infer<typeof AgentHostConfigSchema>;

/** Validated model output of a summary or Docker-read session. */
export const AgentSummarySchema = z.strictObject({
  oneLine: z.string().min(1).max(500),
  full: z.string().min(1).max(20000),
});
export type AgentSummary = z.infer<typeof AgentSummarySchema>;

/** main -> agent host. */
export const AgentHostRequestSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('ping'), nonce: Nonce }),
  z.strictObject({
    type: z.literal('configure'),
    requestId: RequestId,
    config: AgentHostConfigSchema,
  }),
  /** `force` skips the cached answer. */
  z.strictObject({
    type: z.literal('auth_status'),
    requestId: RequestId,
    force: z.boolean().optional(),
  }),
  /** CDU001 placeholder; the host answers VALIDATION_FAILED. Use summary_worktree / summary_docker. */
  z.strictObject({ type: z.literal('summarize'), requestId: RequestId, itemId: ItemIdSchema }),
  /** Summary session over one worktree; the read tools are scoped to item.path. */
  z.strictObject({
    type: z.literal('summary_worktree'),
    requestId: RequestId,
    item: WorktreeItemSchema,
  }),
  /** Docker-read session: no tools; the prompt holds the allowlisted meta and the safety evaluation. */
  z.strictObject({
    type: z.literal('summary_docker'),
    requestId: RequestId,
    item: DockerItemSchema,
  }),
  z.strictObject({
    type: z.literal('chat_send'),
    requestId: RequestId,
    messageId: z.string().min(1).max(128),
    text: ChatSendArgsSchema.shape.text,
  }),
  z.strictObject({ type: z.literal('chat_abort'), messageId: z.string().min(1).max(128) }),
]);
export type AgentHostRequest = z.infer<typeof AgentHostRequestSchema>;

const ReadyMessage = z.strictObject({ type: z.literal('ready') });
const PongMessage = z.strictObject({ type: z.literal('pong'), nonce: Nonce });
const ConfiguredMessage = z.strictObject({ type: z.literal('configured'), requestId: RequestId });
const AuthResultMessage = z.strictObject({
  type: z.literal('auth_result'),
  requestId: RequestId,
  state: AuthStatusSchema.shape.state,
});
const SummaryMessage = z.strictObject({
  type: z.literal('summary'),
  requestId: RequestId,
  summary: AgentSummarySchema,
});
const ChatEventMessage = z.strictObject({ type: z.literal('chat_event'), event: ChatEventSchema });
/**
 * Answers chat_send (the session was started; events follow as chat_event) and chat_abort
 * (`active` says whether a chat with that messageId was running).
 */
const ChatAckMessage = z.strictObject({
  type: z.literal('chat_ack'),
  messageId: z.string().min(1).max(128),
  active: z.boolean(),
});
const ErrorMessage = z.strictObject({
  type: z.literal('error'),
  requestId: RequestId,
  error: AppErrorSchema,
});

/** agent host -> main. */
export const AgentHostMessageSchema = z.discriminatedUnion('type', [
  ReadyMessage,
  PongMessage,
  ConfiguredMessage,
  AuthResultMessage,
  SummaryMessage,
  ChatEventMessage,
  ChatAckMessage,
  ErrorMessage,
]);
export type AgentHostMessage = z.infer<typeof AgentHostMessageSchema>;

/** The agent-host messages that answer a request (carried as the RPC response). */
export const AgentHostResponseSchema = z.discriminatedUnion('type', [
  PongMessage,
  ConfiguredMessage,
  AuthResultMessage,
  SummaryMessage,
  ChatAckMessage,
  ErrorMessage,
]);
export type AgentHostResponse = z.infer<typeof AgentHostResponseSchema>;

/** The agent-host messages pushed outside a request/response pair (RPC events). */
export const AgentHostEventSchema = z.discriminatedUnion('type', [ReadyMessage, ChatEventMessage]);
export type AgentHostEvent = z.infer<typeof AgentHostEventSchema>;

// ---------------------------------------------------------------------------------------
// Chat tool RPCs: the agent host's chat session forwards each MCP tool call to main, which
// answers from the scan registry and plan registry. These travel agent host -> main as RPC
// requests (the reverse direction of everything above). Every request carries the messageId of
// the chat message it belongs to; main refuses a call for any other message.

/** Item ids the model may pass to plan_cleanup in one call. */
export const CHAT_PLAN_ITEMS_MAX = 200;
/** list_items returns at most this many items; the rest is reported as a count. */
export const CHAT_LIST_ITEMS_MAX = 200;

const ChatMessageId = z.string().min(1).max(128);

export const ChatToolRequestSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('chat_tool_list_items'),
    messageId: ChatMessageId,
    kind: z.enum(['worktree', 'docker']).optional(),
  }),
  z.strictObject({
    type: z.literal('chat_tool_get_item_details'),
    messageId: ChatMessageId,
    itemId: ItemIdSchema,
  }),
  z.strictObject({
    type: z.literal('chat_tool_plan_cleanup'),
    messageId: ChatMessageId,
    itemIds: z.array(ItemIdSchema).min(1).max(CHAT_PLAN_ITEMS_MAX),
    action: CleanupActionSchema,
  }),
]);
export type ChatToolRequest = z.infer<typeof ChatToolRequestSchema>;

/**
 * `text` is plain text for the model (the agent host wraps scan data in untrusted-data
 * delimiters). `planId` is set only when plan_cleanup stored a plan.
 */
export const ChatToolReplySchema = z.strictObject({
  type: z.literal('chat_tool_reply'),
  ok: z.boolean(),
  text: z.string().max(200_000),
  planId: z.string().min(1).max(128).optional(),
});
export type ChatToolReply = z.infer<typeof ChatToolReplySchema>;
