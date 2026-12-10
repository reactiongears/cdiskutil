import { z } from 'zod';
import { ChatAbortArgsSchema, ChatEventSchema, ChatSendArgsSchema } from './chat';
import { AppErrorSchema } from './errors';
import { ItemIdSchema } from './ids';
import {
  CleanupActionSchema,
  CleanupPlanSchema,
  CleanupProgressSchema,
  CleanupRunResultSchema,
} from './plan';
import { EXTERNAL_LINK_HOSTS } from './policy';
import {
  DockerItemSchema,
  ScanProgressSchema,
  ScanResultSchema,
  SizeNodeSchema,
  WorktreeItemSchema,
} from './scan';
import { SettingsPatchSchema, SettingsViewSchema } from './settings';

const ByteCount = z.number().int().nonnegative();
const PlanId = z.string().min(1).max(128);
const RunId = z.string().min(1).max(128);

export const ScanStartArgsSchema = z.strictObject({ force: z.boolean() });
export const ScanStartResultSchema = z.strictObject({
  status: z.enum(['started', 'cached', 'already_running']),
});

export const ScanCurrentResultSchema = z.strictObject({
  running: z.boolean(),
  progress: ScanProgressSchema.nullable(),
  result: ScanResultSchema.nullable(),
});

export const WorktreeDetailsSchema = z.strictObject({
  item: WorktreeItemSchema,
  tree: SizeNodeSchema.nullable(),
});
export const DockerDetailsSchema = z.strictObject({
  item: DockerItemSchema,
  usedBy: z.array(z.string().max(256)).max(100),
});

export const SummaryStateSchema = z.discriminatedUnion('state', [
  z.strictObject({
    state: z.literal('ready'),
    oneLine: z.string().max(500),
    full: z.string().max(20000),
    generatedAt: ByteCount,
    /** HEAD sha for worktrees; id + CreatedAt for Docker items. */
    fingerprint: z.string().max(1024),
    headSha: z.string().max(64).nullable(),
  }),
  z.strictObject({ state: z.literal('pending') }),
  z.strictObject({
    state: z.literal('unavailable'),
    /** not_summarizable: a worktree whose folder is missing, prunable or not a git checkout. */
    reason: z.enum([
      'auth_required',
      'disabled',
      'agent_unavailable',
      'failed',
      'not_summarizable',
    ]),
  }),
]);
export type SummaryState = z.infer<typeof SummaryStateSchema>;

export const AuthStatusSchema = z.strictObject({
  state: z.enum(['signed_in', 'signed_out', 'unavailable']),
});
export type AuthStatus = z.infer<typeof AuthStatusSchema>;

export const ToolStatusSchema = z.strictObject({
  found: z.boolean(),
  path: z.string().max(4096).nullable(),
  version: z.string().max(128).nullable(),
  compatible: z.boolean(),
  /** claude only: minimum version (hard floor) and the SDK's recommended version. */
  requiredVersion: z.string().max(128).optional(),
  recommendedVersion: z.string().max(128).optional(),
});
export type ToolStatus = z.infer<typeof ToolStatusSchema>;

export const ToolsStatusSchema = z.strictObject({
  git: ToolStatusSchema,
  docker: ToolStatusSchema,
  claude: ToolStatusSchema,
});
export type ToolsStatus = z.infer<typeof ToolsStatusSchema>;

export const PlanCreateArgsSchema = z.strictObject({
  itemIds: z.array(ItemIdSchema).min(1).max(2000),
  action: CleanupActionSchema,
});
export const PlanConfirmArgsSchema = z.strictObject({
  planId: PlanId,
  planHash: z.string().min(1).max(256),
  overrides: z.array(ItemIdSchema).max(2000),
  typedConfirms: z.record(ItemIdSchema, z.string().max(1024)),
});
export const CleanupExecuteArgsSchema = z.strictObject({
  planId: PlanId,
  confirmationToken: z.string().min(1).max(256),
});

export const CleanupCurrentResultSchema = z
  .strictObject({
    runId: RunId,
    progress: z.array(CleanupProgressSchema),
  })
  .nullable();

const ExternalUrlSchema = z
  .string()
  .max(2048)
  .refine(
    (value) => {
      try {
        const url = new URL(value);
        return (
          url.protocol === 'https:' &&
          url.username === '' &&
          url.password === '' &&
          (EXTERNAL_LINK_HOSTS as readonly string[]).includes(url.hostname)
        );
      } catch {
        return false;
      }
    },
    { message: 'url host is not allowlisted' },
  );

const None = z.undefined();

/** Invoke channels: renderer -> main request/response. */
export const IPC_INVOKE = {
  'scan:start': { args: ScanStartArgsSchema, result: ScanStartResultSchema },
  'scan:cancel': { args: None, result: z.strictObject({ cancelled: z.boolean() }) },
  'scan:current': { args: None, result: ScanCurrentResultSchema },
  'worktree:details': { args: ItemIdSchema, result: WorktreeDetailsSchema },
  'docker:details': { args: ItemIdSchema, result: DockerDetailsSchema },
  'summary:get': { args: ItemIdSchema, result: SummaryStateSchema },
  'summary:regenerate': { args: ItemIdSchema, result: SummaryStateSchema },
  'settings:get': { args: None, result: SettingsViewSchema },
  'settings:set': { args: SettingsPatchSchema, result: SettingsViewSchema },
  'auth:status': { args: None, result: AuthStatusSchema },
  'tools:status': { args: None, result: ToolsStatusSchema },
  'plan:create': { args: PlanCreateArgsSchema, result: z.strictObject({ planId: PlanId }) },
  'plan:get': { args: PlanId, result: CleanupPlanSchema },
  'plan:confirm': {
    args: PlanConfirmArgsSchema,
    result: z.strictObject({ confirmationToken: z.string().min(1).max(256) }),
  },
  'cleanup:execute': { args: CleanupExecuteArgsSchema, result: z.strictObject({ runId: RunId }) },
  'cleanup:current': { args: None, result: CleanupCurrentResultSchema },
  'cleanup:cancel': { args: None, result: z.strictObject({ cancelled: z.boolean() }) },
  'chat:send': {
    args: ChatSendArgsSchema,
    result: z.strictObject({ messageId: z.string().min(1).max(128) }),
  },
  'chat:abort': { args: ChatAbortArgsSchema, result: z.strictObject({ aborted: z.boolean() }) },
  'dialog:pickDirectory': {
    args: None,
    result: z.strictObject({ path: z.string().max(4096).nullable() }),
  },
  'shell:openExternal': {
    args: z.strictObject({ url: ExternalUrlSchema }),
    result: z.strictObject({ opened: z.boolean() }),
  },
  'system:openPrivacySettings': { args: None, result: z.strictObject({ opened: z.boolean() }) },
  /** Asks the app to quit (the before-quit guard still applies). Used by the launch disclaimer. */
  'system:quit': { args: None, result: z.strictObject({ requested: z.literal(true) }) },
} as const satisfies Record<string, { args: z.ZodType; result: z.ZodType }>;

/** Event channels: main -> renderer push. */
export const IPC_EVENTS = {
  'scan:progress': ScanProgressSchema,
  'scan:result': ScanResultSchema,
  'cleanup:progress': CleanupProgressSchema,
  'cleanup:result': CleanupRunResultSchema,
  'chat:event': ChatEventSchema,
} as const satisfies Record<string, z.ZodType>;

export type InvokeChannel = keyof typeof IPC_INVOKE;
export type EventChannel = keyof typeof IPC_EVENTS;
export type InvokeArgs<C extends InvokeChannel> = z.infer<(typeof IPC_INVOKE)[C]['args']>;
export type InvokeResult<C extends InvokeChannel> = z.infer<(typeof IPC_INVOKE)[C]['result']>;
export type EventPayload<C extends EventChannel> = z.infer<(typeof IPC_EVENTS)[C]>;

/** Envelope every invoke handler returns; errors use the taxonomy and never carry a stack. */
export const IpcFailureSchema = z.strictObject({ ok: z.literal(false), error: AppErrorSchema });
export type IpcFailure = z.infer<typeof IpcFailureSchema>;
export type IpcSuccess<T> = { ok: true; value: T };
export type IpcResult<T> = IpcSuccess<T> | IpcFailure;

export function ipcResultSchema<T extends z.ZodType>(value: T) {
  return z.discriminatedUnion('ok', [
    z.strictObject({ ok: z.literal(true), value }),
    IpcFailureSchema,
  ]);
}

type CamelChannel<C extends string> = C extends `${infer A}:${infer B}`
  ? `${A}${Capitalize<B>}`
  : C;

type InvokeFn<C extends InvokeChannel> = [InvokeArgs<C>] extends [undefined]
  ? () => Promise<IpcResult<InvokeResult<C>>>
  : (args: InvokeArgs<C>) => Promise<IpcResult<InvokeResult<C>>>;

/**
 * Renderer-facing API, derived from the channel maps: `scan:start` becomes `scanStart`,
 * event `scan:progress` becomes `onScanProgress` (returns an unsubscribe function).
 * A channel without schemas in IPC_INVOKE / IPC_EVENTS cannot appear here.
 */
export type CduApi = {
  [C in InvokeChannel as CamelChannel<C>]: InvokeFn<C>;
} & {
  [C in EventChannel as `on${Capitalize<CamelChannel<C>>}`]: (
    listener: (payload: EventPayload<C>) => void,
  ) => () => void;
};
