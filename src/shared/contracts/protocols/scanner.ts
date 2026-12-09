import { z } from 'zod';
import { AppErrorSchema } from '../errors';
import { ScanProgressSchema, ScanResultSchema } from '../scan';

const RequestId = z.string().min(1).max(128);

/** main -> scanner. CDU024 extends this union. */
export const ScannerRequestSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('scan'),
    requestId: RequestId,
    devRoots: z.array(z.string().max(4096)).max(50),
    addedPaths: z.array(z.string().max(4096)).max(500),
    staleDays: z.number().int().min(1).max(3650),
    gitPath: z.string().max(4096).nullable(),
    dockerPath: z.string().max(4096).nullable(),
  }),
  z.strictObject({ type: z.literal('cancel'), requestId: RequestId }),
  z.strictObject({ type: z.literal('ping'), nonce: z.string().min(1).max(64) }),
]);
export type ScannerRequest = z.infer<typeof ScannerRequestSchema>;

/** scanner -> main. CDU024 extends this union. */
export const ScannerMessageSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('ready') }),
  z.strictObject({ type: z.literal('pong'), nonce: z.string().min(1).max(64) }),
  z.strictObject({
    type: z.literal('progress'),
    requestId: RequestId,
    progress: ScanProgressSchema,
  }),
  z.strictObject({ type: z.literal('result'), requestId: RequestId, result: ScanResultSchema }),
  z.strictObject({ type: z.literal('error'), requestId: RequestId, error: AppErrorSchema }),
]);
export type ScannerMessage = z.infer<typeof ScannerMessageSchema>;
