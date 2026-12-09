import { z } from 'zod';

export const ERROR_CODES = [
  'VALIDATION_FAILED',
  'UNAUTHORIZED_SENDER',
  'NOT_FOUND',
  'PLAN_EXPIRED',
  'PLAN_STALE',
  'PLAN_HASH_MISMATCH',
  'TOKEN_INVALID',
  'TYPED_CONFIRM_MISMATCH',
  'ACTION_NOT_APPLICABLE',
  'BUSY',
  'TOOL_MISSING',
  'DOCKER_UNAVAILABLE',
  'AUTH_REQUIRED',
  'AGENT_UNAVAILABLE',
  'TIMEOUT',
  'CANCELLED',
  'INTERNAL',
] as const;

export const ErrorCodeSchema = z.enum(ERROR_CODES);
export type ErrorCode = z.infer<typeof ErrorCodeSchema>;

/** The only error shape that crosses a process boundary. Deliberately has no stack. */
export const AppErrorSchema = z.strictObject({
  code: ErrorCodeSchema,
  message: z.string().max(1000),
  retryable: z.boolean().optional(),
});
export type AppError = z.infer<typeof AppErrorSchema>;
