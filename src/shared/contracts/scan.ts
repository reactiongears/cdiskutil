import { z } from 'zod';
import { AppErrorSchema, ErrorCodeSchema } from './errors';
import { DockerItemKindSchema, ItemIdSchema } from './ids';
import { BUILD_DIR_NAMES } from './policy';
import { SafetyEvaluationSchema } from './safety';

const ByteCount = z.number().int().nonnegative();

export const WorktreeFlagsSchema = z.strictObject({
  primary: z.boolean(),
  merged: z.boolean(),
  dirty: z.boolean(),
  unpushed: z.union([ByteCount, z.literal('unknown')]),
  detached: z.boolean(),
  locked: z.boolean(),
  prunable: z.boolean(),
  missing: z.boolean(),
  stale: z.boolean(),
});
export type WorktreeFlags = z.infer<typeof WorktreeFlagsSchema>;

export const OperationInProgressSchema = z.enum([
  'rebase',
  'merge',
  'cherry_pick',
  'revert',
  'bisect',
]);
export type OperationInProgress = z.infer<typeof OperationInProgressSchema>;

export const LastTouchedSourceSchema = z.enum(['head_commit', 'index_mtime', 'mtime']);
export type LastTouchedSource = z.infer<typeof LastTouchedSourceSchema>;

/** Most folders kept in a worktree's size breakdown. */
export const BREAKDOWN_MAX_ENTRIES = 400;

export const BreakdownEntrySchema = z.strictObject({
  /** Path relative to the worktree root. */
  path: z.string().max(4096),
  sizeBytes: ByteCount,
});
export type BreakdownEntry = z.infer<typeof BreakdownEntrySchema>;

export const BuildDirEntrySchema = z.strictObject({
  name: z.enum(BUILD_DIR_NAMES),
  /** Path relative to the worktree root (package roots may be nested). */
  path: z.string().max(4096),
  sizeBytes: ByteCount,
});
export type BuildDirEntry = z.infer<typeof BuildDirEntrySchema>;

export const WorktreeItemSchema = z.strictObject({
  itemId: ItemIdSchema,
  path: z.string().max(4096),
  repo: z.string().max(1024),
  branch: z.string().max(1024).nullable(),
  headSha: z.string().max(64),
  flags: WorktreeFlagsSchema,
  dirtyFileCount: ByteCount,
  operationInProgress: OperationInProgressSchema.nullable(),
  /** Epoch milliseconds. */
  lastTouched: ByteCount,
  lastTouchedSource: LastTouchedSourceSchema,
  /** null while the size walk has not finished or was cancelled. */
  sizeBytes: ByteCount.nullable(),
  breakdown: z.array(BreakdownEntrySchema).max(BREAKDOWN_MAX_ENTRIES),
  buildDirs: z.array(BuildDirEntrySchema),
  safety: SafetyEvaluationSchema,
  /** Commits ahead of the configured upstream; null when there is no upstream. Display only. */
  ahead: ByteCount.nullable(),
  /** Commits behind the configured upstream; null when there is no upstream. Display only. */
  behind: ByteCount.nullable(),
});
export type WorktreeItem = z.infer<typeof WorktreeItemSchema>;

/**
 * Field allowlist for Docker metadata. Strict, all optional: Env, Labels and mount
 * sources are not listed, so they cannot be stored or reach the model.
 */
export const DockerMetaSchema = z.strictObject({
  repoTags: z.array(z.string().max(512)).max(50).optional(),
  imageName: z.string().max(512).optional(),
  dangling: z.boolean().optional(),
  createdAt: z.string().max(64).optional(),
  lastUsedAt: z.string().max(64).optional(),
  state: z.string().max(64).optional(),
  status: z.string().max(256).optional(),
  driver: z.string().max(64).optional(),
  refCount: ByteCount.optional(),
  containerCount: ByteCount.optional(),
  sizeBytes: ByteCount.optional(),
  sharedSizeBytes: ByteCount.optional(),
  uniqueSizeBytes: ByteCount.optional(),
  /** Destination paths inside the container only; never the host-side source. */
  mountDestinations: z.array(z.string().max(1024)).max(100).optional(),
  referencedByContainers: z.array(z.string().max(256)).max(100).optional(),
});
export type DockerMeta = z.infer<typeof DockerMetaSchema>;

export const DockerItemSchema = z.strictObject({
  itemId: ItemIdSchema,
  dockerKind: DockerItemKindSchema,
  dockerId: z.string().max(512),
  name: z.string().max(512),
  /** null when Docker did not report a size. */
  sizeBytes: ByteCount.nullable(),
  inUse: z.union([z.boolean(), z.literal('unknown')]),
  /** CreatedAt string, part of the item fingerprint. */
  createdAt: z.string().max(64),
  meta: DockerMetaSchema,
  safety: SafetyEvaluationSchema,
});
export type DockerItem = z.infer<typeof DockerItemSchema>;

export const DockerInfoSchema = z.strictObject({
  state: z.enum(['not_installed', 'not_running', 'timed_out', 'unsupported_context', 'ok']),
  contextName: z.string().max(256).nullable(),
  daemonId: z.string().max(256).nullable(),
  /** Host size of the Docker VM disk (e.g. Docker.raw); shown separately. */
  vmDiskBytes: ByteCount.nullable(),
});
export type DockerInfo = z.infer<typeof DockerInfoSchema>;

export const SizeNodeSchema = z.strictObject({
  name: z.string().max(1024),
  sizeBytes: ByteCount,
  get children() {
    return z.array(SizeNodeSchema).max(200).optional();
  },
});
export type SizeNode = z.infer<typeof SizeNodeSchema>;

export const ScanResultSchema = z.strictObject({
  /** false for partial snapshots emitted while the scan is still running. */
  final: z.boolean(),
  /** Present when the scan failed; items gathered so far may still be present. */
  error: AppErrorSchema.optional(),
  scannedAt: ByteCount,
  worktrees: z.array(WorktreeItemSchema),
  dockerItems: z.array(DockerItemSchema),
  docker: DockerInfoSchema,
  deniedPaths: z.array(z.string().max(4096)),
});
export type ScanResult = z.infer<typeof ScanResultSchema>;

export const ScanPhaseSchema = z.enum(['discover', 'git', 'size', 'docker', 'failed']);
export type ScanPhase = z.infer<typeof ScanPhaseSchema>;

export const ScanProgressSchema = z
  .strictObject({
    phase: ScanPhaseSchema,
    /** Required when phase is 'failed'. */
    error: ErrorCodeSchema.optional(),
    repos: ByteCount,
    worktrees: ByteCount,
    bytes: ByteCount,
    currentPath: z.string().max(4096).nullable(),
    /**
     * Units finished in the current phase: repos read in 'git', worktrees measured in 'size'.
     * Omitted in 'discover' and 'docker', which have no unit count.
     */
    done: ByteCount.optional(),
    /** Units the current phase will process in all; `done` counts up to it. */
    total: ByteCount.optional(),
  })
  .refine((p) => p.phase !== 'failed' || p.error !== undefined, {
    message: 'error code required when phase is failed',
    path: ['error'],
  });
export type ScanProgress = z.infer<typeof ScanProgressSchema>;
