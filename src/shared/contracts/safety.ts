import { z } from 'zod';
import { DockerItemKindSchema } from './ids';

export const VerdictSchema = z.enum(['Safe', 'Review', 'Keep']);
export type Verdict = z.infer<typeof VerdictSchema>;

/** Display badge. Worktree precedence: primary > uncommitted > unpushed > merged > stale. */
export const SafetyTileSchema = z.enum([
  'primary',
  'uncommitted',
  'unpushed',
  'merged',
  'stale',
  'active',
  'in_use',
  'database',
  'unreferenced',
  'unknown',
]);
export type SafetyTile = z.infer<typeof SafetyTileSchema>;

export const ReasonCodeSchema = z.enum([
  'primary',
  'dirty',
  'operation_in_progress',
  'unpushed',
  'unpushed_unknown',
  'locked',
  'detached',
  'missing',
  'prunable',
  'volume_unmounted',
  'merged',
  'stale',
  'recently_touched',
  'in_use',
  'in_use_unknown',
  'database_volume',
  'database_image',
  'unreferenced_no_signal',
  'daemon_unavailable',
  /** The worktree's git repository could not be resolved, so no command can be built for it. */
  'repo_unresolved',
]);
export type ReasonCode = z.infer<typeof ReasonCodeSchema>;

const WorktreeFreshStatusSchema = z.strictObject({
  kind: z.literal('worktree'),
  primary: z.boolean(),
  merged: z.boolean(),
  dirty: z.boolean(),
  unpushed: z.union([z.number().int().nonnegative(), z.literal('unknown')]),
  detached: z.boolean(),
  locked: z.boolean(),
  prunable: z.boolean(),
  missing: z.boolean(),
  stale: z.boolean(),
  operationInProgress: z.boolean(),
  volumeMounted: z.boolean(),
});

const DockerFreshStatusSchema = z.strictObject({
  kind: z.literal('docker'),
  dockerKind: DockerItemKindSchema,
  inUse: z.union([z.boolean(), z.literal('unknown')]),
  databaseSignal: z.boolean(),
  daemonOk: z.boolean(),
});

/** Status re-read immediately before a decision (evaluateSafety input). */
export const FreshStatusSchema = z.discriminatedUnion('kind', [
  WorktreeFreshStatusSchema,
  DockerFreshStatusSchema,
]);
export type FreshStatus = z.infer<typeof FreshStatusSchema>;

export const SafetyEvaluationSchema = z.strictObject({
  removable: z.boolean(),
  needsOverride: z.boolean(),
  needsTypedConfirm: z.boolean(),
  verdict: VerdictSchema,
  tile: SafetyTileSchema,
  reasons: z.array(ReasonCodeSchema),
});
export type SafetyEvaluation = z.infer<typeof SafetyEvaluationSchema>;
