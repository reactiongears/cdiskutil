import { z } from 'zod';
import { AppErrorSchema } from '../errors';
import { ItemIdSchema } from '../ids';
import {
  BREAKDOWN_MAX_ENTRIES,
  BreakdownEntrySchema,
  BuildDirEntrySchema,
  ScanProgressSchema,
  ScanResultSchema,
} from '../scan';

const RequestId = z.string().min(1).max(128);
const Nonce = z.string().min(1).max(64);

/**
 * A worktree whose size the scanner may reuse instead of walking it again. Main lists only
 * items whose cached row is still fresh; the scanner skips the walk when the fingerprint it
 * just computed from git still equals `fingerprint`.
 */
export const ScanSkipEntrySchema = z.strictObject({
  itemId: ItemIdSchema,
  fingerprint: z.string().min(1).max(128),
  sizeBytes: z.number().int().nonnegative(),
  breakdown: z.array(BreakdownEntrySchema).max(BREAKDOWN_MAX_ENTRIES),
  buildDirs: z.array(BuildDirEntrySchema).max(1000),
});
export type ScanSkipEntry = z.infer<typeof ScanSkipEntrySchema>;

export const ScanRequestSchema = z.strictObject({
  type: z.literal('scan'),
  requestId: RequestId,
  devRoots: z.array(z.string().max(4096)).max(50),
  addedPaths: z.array(z.string().max(4096)).max(500),
  staleDays: z.number().int().min(1).max(3650),
  gitPath: z.string().max(4096).nullable(),
  dockerPath: z.string().max(4096).nullable(),
  /** Unchanged fresh worktrees whose size walk can be skipped. */
  skip: z.array(ScanSkipEntrySchema).max(5000).optional(),
});
export type ScanRequest = z.infer<typeof ScanRequestSchema>;

/** main -> scanner. */
export const ScannerRequestSchema = z.discriminatedUnion('type', [
  ScanRequestSchema,
  z.strictObject({ type: z.literal('cancel'), requestId: RequestId }),
  z.strictObject({ type: z.literal('ping'), nonce: Nonce }),
]);
export type ScannerRequest = z.infer<typeof ScannerRequestSchema>;

const ReadyMessage = z.strictObject({ type: z.literal('ready') });
const PongMessage = z.strictObject({ type: z.literal('pong'), nonce: Nonce });
const ProgressMessage = z.strictObject({
  type: z.literal('progress'),
  requestId: RequestId,
  progress: ScanProgressSchema,
});
/** A snapshot taken while the scan runs; result.final is false. */
const PartialMessage = z.strictObject({
  type: z.literal('partial'),
  requestId: RequestId,
  result: ScanResultSchema,
});
const ResultMessage = z.strictObject({
  type: z.literal('result'),
  requestId: RequestId,
  result: ScanResultSchema,
});
const ErrorMessage = z.strictObject({
  type: z.literal('error'),
  requestId: RequestId,
  error: AppErrorSchema,
});

/** scanner -> main. */
export const ScannerMessageSchema = z.discriminatedUnion('type', [
  ReadyMessage,
  PongMessage,
  ProgressMessage,
  PartialMessage,
  ResultMessage,
  ErrorMessage,
]);
export type ScannerMessage = z.infer<typeof ScannerMessageSchema>;

/**
 * The scanner messages that answer a request (carried as the RPC response): pong for a ping,
 * result for a scan, error as the acknowledgement of a `cancel` request.
 */
export const ScannerResponseSchema = z.discriminatedUnion('type', [
  PongMessage,
  ResultMessage,
  ErrorMessage,
]);
export type ScannerResponse = z.infer<typeof ScannerResponseSchema>;

/** The scanner messages that are pushed while a request runs or at startup (RPC events). */
export const ScannerEventSchema = z.discriminatedUnion('type', [
  ReadyMessage,
  ProgressMessage,
  PartialMessage,
]);
export type ScannerEvent = z.infer<typeof ScannerEventSchema>;
