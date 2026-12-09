import { z } from 'zod';
import { ChatEventSchema, ChatSendArgsSchema } from '../chat';
import { AppErrorSchema } from '../errors';
import { ItemIdSchema } from '../ids';

const RequestId = z.string().min(1).max(128);

/** main -> agent host. CDU029 and CDU031 extend this union. */
export const AgentHostRequestSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('ping'), nonce: z.string().min(1).max(64) }),
  z.strictObject({ type: z.literal('auth_status'), requestId: RequestId }),
  z.strictObject({ type: z.literal('summarize'), requestId: RequestId, itemId: ItemIdSchema }),
  z.strictObject({
    type: z.literal('chat_send'),
    requestId: RequestId,
    messageId: z.string().min(1).max(128),
    text: ChatSendArgsSchema.shape.text,
  }),
  z.strictObject({ type: z.literal('chat_abort'), messageId: z.string().min(1).max(128) }),
]);
export type AgentHostRequest = z.infer<typeof AgentHostRequestSchema>;

/** agent host -> main. CDU029 and CDU031 extend this union. */
export const AgentHostMessageSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('ready') }),
  z.strictObject({ type: z.literal('pong'), nonce: z.string().min(1).max(64) }),
  z.strictObject({ type: z.literal('chat_event'), event: ChatEventSchema }),
  z.strictObject({ type: z.literal('error'), requestId: RequestId, error: AppErrorSchema }),
]);
export type AgentHostMessage = z.infer<typeof AgentHostMessageSchema>;
