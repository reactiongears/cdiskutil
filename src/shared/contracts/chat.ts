import { z } from 'zod';
import { AppErrorSchema } from './errors';
import { CHAT_TEXT_MAX } from './policy';

const MessageId = z.string().min(1).max(128);

export const ChatSendArgsSchema = z.strictObject({
  text: z.string().min(1).max(CHAT_TEXT_MAX),
});
export type ChatSendArgs = z.infer<typeof ChatSendArgsSchema>;

export const ChatAbortArgsSchema = z.strictObject({ messageId: MessageId });
export type ChatAbortArgs = z.infer<typeof ChatAbortArgsSchema>;

export const ChatEventSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('message_start'), messageId: MessageId }),
  z.strictObject({
    type: z.literal('text_delta'),
    messageId: MessageId,
    text: z.string().max(65536),
  }),
  z.strictObject({
    type: z.literal('tool_use'),
    messageId: MessageId,
    toolUseId: z.string().min(1).max(128),
    name: z.string().min(1).max(128),
  }),
  z.strictObject({
    type: z.literal('tool_result'),
    messageId: MessageId,
    toolUseId: z.string().min(1).max(128),
    ok: z.boolean(),
  }),
  /** Carries only the plan id; the card fetches the plan via plan:get. */
  z.strictObject({
    type: z.literal('plan'),
    messageId: MessageId,
    planId: z.string().min(1).max(128),
  }),
  z.strictObject({ type: z.literal('error'), messageId: MessageId, error: AppErrorSchema }),
  z.strictObject({ type: z.literal('done'), messageId: MessageId }),
]);
export type ChatEvent = z.infer<typeof ChatEventSchema>;
