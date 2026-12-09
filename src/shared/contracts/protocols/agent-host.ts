import { z } from 'zod';
import { ChatEventSchema, ChatSendArgsSchema } from '../chat';
import { AppErrorSchema } from '../errors';
import { ItemIdSchema } from '../ids';
import { AuthStatusSchema } from '../ipc';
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

/** main -> agent host. CDU031 extends this union. */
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
const ErrorMessage = z.strictObject({
  type: z.literal('error'),
  requestId: RequestId,
  error: AppErrorSchema,
});

/** agent host -> main. CDU031 extends this union. */
export const AgentHostMessageSchema = z.discriminatedUnion('type', [
  ReadyMessage,
  PongMessage,
  ConfiguredMessage,
  AuthResultMessage,
  SummaryMessage,
  ChatEventMessage,
  ErrorMessage,
]);
export type AgentHostMessage = z.infer<typeof AgentHostMessageSchema>;

/** The agent-host messages that answer a request (carried as the RPC response). */
export const AgentHostResponseSchema = z.discriminatedUnion('type', [
  PongMessage,
  ConfiguredMessage,
  AuthResultMessage,
  SummaryMessage,
  ErrorMessage,
]);
export type AgentHostResponse = z.infer<typeof AgentHostResponseSchema>;

/** The agent-host messages pushed outside a request/response pair (RPC events). */
export const AgentHostEventSchema = z.discriminatedUnion('type', [ReadyMessage, ChatEventMessage]);
export type AgentHostEvent = z.infer<typeof AgentHostEventSchema>;
