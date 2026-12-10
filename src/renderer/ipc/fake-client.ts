// Scenario-driven fake of the preload bridge (window.cdu), for the browser-only dev server and
// renderer tests. Every invoke result and every pushed event is parsed through the schemas in
// ipc.ts before it is handed out, so a fixture or handler that drifts from the contracts throws
// instead of silently feeding the UI data main would never send.
import {
  CONFIRMATION_TOKEN_TTL_MS,
  DEFAULT_SETTINGS,
  IPC_EVENTS,
  IPC_INVOKE,
  MAX_LIVE_PLANS,
  PLAN_TTL_MS,
  ipcResultSchema,
  resolveAction,
  type AppError,
  type CduApi,
  type CleanupAction,
  type CleanupPlan,
  type CleanupProgress,
  type DockerInfo,
  type DockerItem,
  type ErrorCode,
  type EventChannel,
  type EventPayload,
  type ExecReason,
  type ExecResult,
  type InvokeArgs,
  type InvokeChannel,
  type InvokeResult,
  type IpcFailure,
  type IpcResult,
  type IpcSuccess,
  type PlanItem,
  type PlanItemKind,
  type RequiredControl,
  type ScanProgress,
  type ScanResult,
  type Settings,
  type SizeNode,
  type SummaryState,
  type ToolsStatus,
  type WorktreeItem,
} from '@shared/contracts';
import { evaluateSafety } from '@lib/safety/evaluate-safety';
import { buildFixtureData, buildLargeScan, freshStatusFor } from './fixtures';
import type { FakeClientOptions } from './scenarios';

export type FakeClient = CduApi & { dispose: () => void };

type Handler<C extends InvokeChannel> = (
  args: InvokeArgs<C>,
) => IpcResult<InvokeResult<C>> | Promise<IpcResult<InvokeResult<C>>>;
type Handlers = { [C in InvokeChannel]: Handler<C> };

const RESULT_SCHEMAS = Object.fromEntries(
  (Object.keys(IPC_INVOKE) as InvokeChannel[]).map((channel) => [
    channel,
    ipcResultSchema(IPC_INVOKE[channel].result),
  ]),
) as unknown as Record<InvokeChannel, ReturnType<typeof ipcResultSchema>>;

const DEV_ROOT = '/Users/mike/Documents/_dev';
const PERMISSION_DENIED_REPOS = new Set(['jema-move', 'rag-lab']);
const SCAN_PROGRESS_STEPS = 8;

function success<T>(value: T): IpcSuccess<T> {
  return { ok: true, value };
}

function failure(code: ErrorCode, message: string, retryable?: boolean): IpcFailure {
  const error: AppError =
    retryable === undefined ? { code, message } : { code, message, retryable };
  return { ok: false, error };
}

/** FNV-1a; the fake only needs a stable, content-derived plan hash. */
function hashOf(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `fnv1a-${hash.toString(16).padStart(8, '0')}-${text.length}`;
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

type CatalogItem = WorktreeItem | DockerItem;

function isWorktree(item: CatalogItem): item is WorktreeItem {
  return 'flags' in item;
}

function nameOf(item: CatalogItem): string {
  return isWorktree(item) ? item.path : item.name;
}

interface Dataset {
  worktrees: WorktreeItem[];
  dockerItems: DockerItem[];
  trees: Record<string, SizeNode>;
  docker: DockerInfo;
  deniedPaths: string[];
  error?: AppError;
}

const DOCKER_INFO: Record<DockerInfo['state'], DockerInfo> = {
  ok: {
    state: 'ok',
    contextName: 'desktop-linux',
    daemonId: 'f3b1a6e2-7c04-4d95-9a18-2e6c0b5d71f4',
    vmDiskBytes: 65_100_000_000,
  },
  not_installed: { state: 'not_installed', contextName: null, daemonId: null, vmDiskBytes: null },
  not_running: {
    state: 'not_running',
    contextName: 'desktop-linux',
    daemonId: null,
    vmDiskBytes: null,
  },
  timed_out: {
    state: 'timed_out',
    contextName: 'desktop-linux',
    daemonId: null,
    vmDiskBytes: null,
  },
  unsupported_context: {
    state: 'unsupported_context',
    contextName: 'ssh://build-box',
    daemonId: null,
    vmDiskBytes: null,
  },
};

function resolveDataset(options: FakeClientOptions): Dataset {
  const scenario = options.scan ?? 'ok';
  const dockerState = options.docker ?? 'ok';
  const base = options.data ?? buildFixtureData();
  const docker = DOCKER_INFO[dockerState];
  const dockerItems = dockerState === 'ok' ? base.dockerItems : [];

  switch (scenario) {
    case 'empty':
      return { worktrees: [], dockerItems: [], trees: {}, docker, deniedPaths: [] };
    case 'failed':
      return {
        worktrees: [],
        dockerItems: [],
        trees: {},
        docker,
        deniedPaths: [],
        error: {
          code: 'INTERNAL',
          message: 'The scan stopped unexpectedly. Try again.',
          retryable: true,
        },
      };
    case 'permission_denied':
      return {
        worktrees: base.worktrees.filter((w) => !PERMISSION_DENIED_REPOS.has(w.repo)),
        dockerItems,
        trees: base.trees,
        docker,
        deniedPaths: [
          `${DEV_ROOT}/jema-move`,
          `${DEV_ROOT}/rag-lab`,
          '/Users/mike/Documents/Archive',
        ],
      };
    case 'large': {
      const large = options.largeScan ?? buildLargeScan(5000).scan;
      return {
        worktrees: large.worktrees,
        dockerItems: dockerState === 'ok' ? large.dockerItems : [],
        trees: {},
        docker,
        deniedPaths: [],
      };
    }
    case 'ok':
      return {
        worktrees: base.worktrees,
        dockerItems,
        trees: base.trees,
        docker,
        deniedPaths: [],
      };
  }
}

const PLAN_KIND: Record<DockerItem['dockerKind'], PlanItemKind> = {
  image: 'docker_image',
  container: 'docker_container',
  volume: 'docker_volume',
  action: 'docker_action',
};

function planKindOf(item: CatalogItem): PlanItemKind {
  return isWorktree(item) ? 'worktree' : PLAN_KIND[item.dockerKind];
}

function argvFor(item: CatalogItem, action: CleanupAction): string[][] {
  if (isWorktree(item)) {
    if (action === 'clear_build_dirs') return [];
    const argv = [['git', 'worktree', 'remove', '--', item.path]];
    if (action === 'remove_with_branch' && item.branch !== null) {
      argv.push(['git', 'branch', '-D', item.branch]);
    }
    return argv;
  }
  switch (item.dockerKind) {
    case 'image':
      return [['docker', 'image', 'rm', item.dockerId]];
    case 'container':
      return [['docker', 'rm', item.dockerId]];
    case 'volume':
      return [['docker', 'volume', 'rm', item.dockerId]];
    case 'action':
      return item.dockerId === 'builder-prune'
        ? [['docker', 'builder', 'prune', '-f']]
        : [['docker', 'image', 'prune', '-f']];
  }
}

function overrideLabel(item: CatalogItem, reasons: readonly string[]): string {
  if (!isWorktree(item)) return 'Removal cannot be undone';
  const parts: string[] = [];
  if (reasons.includes('dirty')) {
    parts.push(`${plural(item.dirtyFileCount, 'uncommitted file')} will be lost`);
  }
  if (reasons.includes('operation_in_progress')) {
    parts.push(
      `A ${(item.operationInProgress ?? 'git operation').replace('_', '-')} is in progress`,
    );
  }
  if (typeof item.flags.unpushed === 'number' && item.flags.unpushed > 0) {
    parts.push(`${plural(item.flags.unpushed, 'unpushed commit')} will be lost`);
  }
  if (reasons.includes('unpushed_unknown')) parts.push('Unpushed commits could not be checked');
  if (reasons.includes('locked')) parts.push('The worktree is locked');
  if (reasons.includes('detached'))
    parts.push('HEAD is detached; its commits may become unreachable');
  return parts.length > 0 ? parts.join('; ') : 'Removal cannot be undone';
}

function buildPlanItem(item: CatalogItem, action: CleanupAction): PlanItem {
  const kind = planKindOf(item);
  const resolved = resolveAction(action, kind) ?? action;
  const evaluation = evaluateSafety(item, freshStatusFor(item), resolved);
  const controls: RequiredControl[] = [];
  if (evaluation.needsOverride) {
    controls.push({ kind: 'override', label: overrideLabel(item, evaluation.reasons) });
  }
  if (evaluation.needsTypedConfirm) {
    controls.push({
      kind: 'typed_confirm',
      label: `Permanently deletes the database volume ${nameOf(item)}. Type its name to confirm.`,
    });
  }

  const planItem: PlanItem = {
    itemId: item.itemId,
    kind,
    label: isWorktree(item) ? `${item.repo} · ${item.branch ?? 'detached HEAD'}` : item.name,
    path: isWorktree(item) ? item.path : '',
    sizeBytes: item.sizeBytes,
    evaluation,
    argv: evaluation.removable ? argvFor(item, resolved) : [],
    fingerprint: isWorktree(item) ? item.headSha : `${item.dockerId}@${item.createdAt}`,
    requiredControls: controls,
  };
  if (isWorktree(item) && resolved === 'clear_build_dirs') {
    planItem.deletePaths = item.buildDirs.map((dir) => `${item.path}/${dir.path}`);
  }
  if (evaluation.needsTypedConfirm) planItem.expectedTypedName = nameOf(item);
  if (!isWorktree(item) && item.dockerKind === 'action') {
    planItem.reclaimableBytes = item.sizeBytes ?? 0;
  }
  return planItem;
}

function execReasonFor(item: PlanItem): ExecReason {
  const reasons = item.evaluation.reasons;
  if (reasons.includes('primary')) return 'primary';
  if (reasons.includes('in_use') || reasons.includes('in_use_unknown')) return 'in_use';
  if (reasons.includes('volume_unmounted')) return 'unmounted';
  return 'blocked';
}

function summaryFor(item: CatalogItem, generatedAt: number): SummaryState {
  if (isWorktree(item)) {
    const branch = item.branch ?? 'a detached HEAD';
    const verdict = item.safety.verdict;
    const oneLine =
      verdict === 'Safe'
        ? `${branch} is merged or gone; removing it frees the disk and loses no work.`
        : verdict === 'Keep'
          ? `${branch} is in active use; keep it.`
          : `${branch} has work that is not on the remote; review before removing.`;
    return {
      state: 'ready',
      oneLine,
      full: `${oneLine}\n\nLast touched ${new Date(item.lastTouched).toISOString().slice(0, 10)}. Branch ${branch} in ${item.repo}.`,
      generatedAt,
      fingerprint: item.headSha,
      headSha: item.headSha,
    };
  }
  const oneLine =
    item.safety.verdict === 'Keep'
      ? `${item.name} is in use or holds database data; keep it.`
      : `${item.name} is not referenced by any container.`;
  return {
    state: 'ready',
    oneLine,
    full: `${oneLine}\n\nDocker ${item.dockerKind} ${item.dockerId}.`,
    generatedAt,
    fingerprint: `${item.dockerId}@${item.createdAt}`,
    headSha: null,
  };
}

interface PlanRecord {
  plan: Omit<CleanupPlan, 'stale'>;
  generation: number;
}

interface TokenRecord {
  planId: string;
  issuedAt: number;
  overrides: Set<string>;
  used: boolean;
}

interface ActiveRun {
  runId: string;
  progress: Map<string, CleanupProgress>;
  cancelled: boolean;
}

export function createFakeClient(options: FakeClientOptions = {}): FakeClient {
  const latencyMs = options.latencyMs ?? 0;
  const scanStepMs = options.scanStepMs ?? latencyMs;
  const now = options.now ?? (() => Date.now());
  const auth = options.auth ?? 'signed_in';
  const authBlocked = auth !== 'signed_in';
  const dataset = resolveDataset(options);
  const catalog = new Map<string, CatalogItem>(
    [...dataset.worktrees, ...dataset.dockerItems].map((item) => [item.itemId, item]),
  );

  let disposed = false;
  let seq = 0;
  let settings: Settings = {
    ...DEFAULT_SETTINGS,
    devRoots: [DEV_ROOT],
    firstRunCompleted: true,
    // Accepted unless a test (or the dev server's scenario) is about the launch gate.
    disclaimerAccepted: options.disclaimerAccepted ?? true,
  };

  const listeners = new Map<EventChannel, Set<(payload: unknown) => void>>();
  const plans = new Map<string, PlanRecord>();
  const tokens = new Map<string, TokenRecord>();
  const chats = new Map<string, { aborted: boolean; finished: boolean }>();
  let scanGeneration = 0;
  const scan = {
    running: false,
    cancelled: false,
    progress: null as ScanProgress | null,
    result: null as ScanResult | null,
  };
  let activeRun: ActiveRun | null = null;

  const nextId = (prefix: string): string => {
    seq += 1;
    return `${prefix}-${seq}`;
  };

  /** Always a macrotask, so streamed events interleave with the caller's awaits. */
  const sleep = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      setTimeout(resolve, ms);
    });

  const background = (task: () => Promise<void>): void => {
    void task().catch((error: unknown) => {
      // Surface drift loudly instead of leaving an unhandled rejection nobody sees.
      queueMicrotask(() => {
        throw error;
      });
    });
  };

  function emit<C extends EventChannel>(channel: C, payload: unknown): void {
    const parsed = IPC_EVENTS[channel].parse(payload) as EventPayload<C>;
    for (const listener of [...(listeners.get(channel) ?? [])]) {
      try {
        listener(parsed);
      } catch (error) {
        console.error(`[fake-ipc] ${channel} listener threw`, error);
      }
    }
  }

  function subscribe<C extends EventChannel>(channel: C) {
    return (listener: (payload: EventPayload<C>) => void): (() => void) => {
      if (typeof listener !== 'function') throw new TypeError('listener must be a function');
      const set = listeners.get(channel) ?? new Set<(payload: unknown) => void>();
      const wrapped = listener as unknown as (payload: unknown) => void;
      set.add(wrapped);
      listeners.set(channel, set);
      return () => {
        set.delete(wrapped);
      };
    };
  }

  // ---- scan ---------------------------------------------------------------------------------

  function partialResult(): ScanResult {
    return {
      final: false,
      scannedAt: now(),
      worktrees: dataset.worktrees.map((w) => ({
        ...w,
        sizeBytes: null,
        breakdown: [],
        buildDirs: [],
      })),
      dockerItems: [],
      docker: dataset.docker,
      deniedPaths: dataset.deniedPaths,
    };
  }

  function finalResult(cancelled: boolean): ScanResult {
    if (cancelled) {
      return {
        ...partialResult(),
        final: true,
        error: { code: 'CANCELLED', message: 'The scan was cancelled.' },
      };
    }
    const result: ScanResult = {
      final: true,
      scannedAt: now(),
      worktrees: dataset.worktrees,
      dockerItems: dataset.dockerItems,
      docker: dataset.docker,
      deniedPaths: dataset.deniedPaths,
    };
    if (dataset.error) result.error = dataset.error;
    return result;
  }

  /** Evenly spaced counts ending exactly at `total` (at most SCAN_PROGRESS_STEPS of them). */
  const ramp = (total: number): number[] => {
    const steps = Math.min(total, SCAN_PROGRESS_STEPS);
    return Array.from({ length: steps }, (_, i) => Math.ceil((total * (i + 1)) / steps));
  };

  function progressSnapshots(): ScanProgress[] {
    const repoCount = new Set(dataset.worktrees.map((w) => w.repo)).size;
    const paths = dataset.worktrees.map((w) => w.path);
    const totalBytes = dataset.worktrees.reduce((sum, w) => sum + (w.sizeBytes ?? 0), 0);
    const pathAt = (count: number): string | null => paths[Math.max(0, count - 1)] ?? null;
    const snapshots: ScanProgress[] = [
      { phase: 'discover', repos: 0, worktrees: 0, bytes: 0, currentPath: DEV_ROOT },
    ];

    if (dataset.error) {
      snapshots.push({
        phase: 'failed',
        error: dataset.error.code,
        repos: 0,
        worktrees: 0,
        bytes: 0,
        currentPath: null,
      });
      return snapshots;
    }
    for (const repos of ramp(repoCount)) {
      snapshots.push({
        phase: 'discover',
        repos,
        worktrees: 0,
        bytes: 0,
        currentPath: pathAt(Math.ceil((paths.length * repos) / repoCount)),
      });
    }
    for (const worktrees of ramp(paths.length)) {
      snapshots.push({
        phase: 'git',
        repos: repoCount,
        worktrees,
        bytes: 0,
        currentPath: pathAt(worktrees),
        // Repos read so far: the share of worktrees listed, as the scanner reads repo by repo.
        done: Math.ceil((repoCount * worktrees) / paths.length),
        total: repoCount,
      });
    }
    // A missing worktree has nothing on disk to measure, so the scanner does not count it.
    const measurable = dataset.worktrees.filter((w) => !w.flags.missing).length;
    for (let step = 1; step <= SCAN_PROGRESS_STEPS; step += 1) {
      snapshots.push({
        phase: 'size',
        repos: repoCount,
        worktrees: paths.length,
        bytes: Math.floor((totalBytes * step) / SCAN_PROGRESS_STEPS),
        currentPath: pathAt(Math.ceil((paths.length * step) / SCAN_PROGRESS_STEPS)),
        done: Math.ceil((measurable * step) / SCAN_PROGRESS_STEPS),
        total: measurable,
      });
    }
    snapshots.push({
      phase: 'docker',
      repos: repoCount,
      worktrees: paths.length,
      bytes: totalBytes,
      currentPath: null,
    });
    return snapshots;
  }

  async function runScan(): Promise<void> {
    let partialSent = false;
    for (const snapshot of progressSnapshots()) {
      scan.progress = snapshot;
      emit('scan:progress', snapshot);
      await sleep(scanStepMs);
      if (disposed || scan.cancelled) break;
      if (!partialSent && snapshot.phase === 'size') {
        partialSent = true;
        scan.result = partialResult();
        emit('scan:result', scan.result);
      }
    }
    if (disposed) return;
    const result = finalResult(scan.cancelled);
    scan.running = false;
    scan.cancelled = false;
    scan.progress = null;
    scan.result = result;
    emit('scan:result', result);
  }

  // ---- plans --------------------------------------------------------------------------------

  function createPlan(itemIds: string[], action: CleanupAction): IpcResult<{ planId: string }> {
    const unique = [...new Set(itemIds)];
    const items: PlanItem[] = [];
    for (const itemId of unique) {
      const item = catalog.get(itemId);
      if (!item) return failure('NOT_FOUND', `Item ${itemId} is not in the current scan.`);
      if (resolveAction(action, planKindOf(item)) === null) {
        return failure('ACTION_NOT_APPLICABLE', `${action} does not apply to ${nameOf(item)}.`);
      }
      items.push(buildPlanItem(item, action));
    }
    const planId = nextId('plan');
    const createdAt = now();
    plans.set(planId, {
      generation: scanGeneration,
      plan: {
        planId,
        planHash: hashOf(`${action}|${items.map((i) => `${i.itemId}:${i.fingerprint}`).join(',')}`),
        items,
        expiresAt: createdAt + PLAN_TTL_MS,
      },
    });
    while (plans.size > MAX_LIVE_PLANS) {
      const oldest = plans.keys().next().value;
      if (oldest === undefined) break;
      plans.delete(oldest);
    }
    return success({ planId });
  }

  function openPlan(planId: string): { record: PlanRecord } | { error: IpcFailure } {
    const record = plans.get(planId);
    if (!record) return { error: failure('NOT_FOUND', 'That plan does not exist.') };
    if (now() >= record.plan.expiresAt) {
      return { error: failure('PLAN_EXPIRED', 'This plan expired. Review the items again.') };
    }
    if (record.generation !== scanGeneration) {
      return { error: failure('PLAN_STALE', 'The scan changed since this plan was made.') };
    }
    return { record };
  }

  // ---- cleanup ------------------------------------------------------------------------------

  function decide(
    item: PlanItem,
    overrides: ReadonlySet<string>,
    fault: { pending: boolean },
  ): ExecResult {
    const { evaluation } = item;
    if (!evaluation.removable) {
      return { itemId: item.itemId, status: 'skipped_blocked', reason: execReasonFor(item) };
    }
    if (evaluation.needsOverride && !overrides.has(item.itemId)) {
      return { itemId: item.itemId, status: 'skipped_blocked', reason: 'not_confirmed' };
    }
    const scenario = options.cleanup ?? 'ok';
    if (fault.pending && scenario === 'failed') {
      fault.pending = false;
      return {
        itemId: item.itemId,
        status: 'failed',
        reason: 'command_failed',
        stderrSummary: 'error: simulated failure: the directory is busy',
      };
    }
    if (fault.pending && scenario === 'skipped_changed') {
      fault.pending = false;
      return { itemId: item.itemId, status: 'skipped_changed', reason: 'changed' };
    }
    if (evaluation.reasons.includes('missing')) {
      return { itemId: item.itemId, status: 'already_gone', measuredFreedBytes: 0 };
    }
    return {
      itemId: item.itemId,
      status: 'removed',
      measuredFreedBytes: item.reclaimableBytes ?? item.sizeBytes ?? 0,
    };
  }

  function startRun(record: PlanRecord, overrides: ReadonlySet<string>): string {
    const runId = nextId('run');
    const run: ActiveRun = { runId, progress: new Map(), cancelled: false };
    activeRun = run;
    const items = record.plan.items;
    for (const item of items) {
      run.progress.set(item.itemId, { runId, itemId: item.itemId, state: 'queued' });
    }

    const report = (progress: CleanupProgress): void => {
      run.progress.set(progress.itemId, progress);
      emit('cleanup:progress', progress);
    };

    background(async () => {
      for (const queued of [...run.progress.values()]) emit('cleanup:progress', queued);
      await sleep(latencyMs);
      const fault = { pending: true };
      const results: ExecResult[] = [];
      for (const item of items) {
        if (disposed) return;
        if (run.cancelled) {
          const result: ExecResult = {
            itemId: item.itemId,
            status: 'skipped_cancelled',
            reason: 'cancelled',
          };
          results.push(result);
          report({ runId, itemId: item.itemId, state: result.status });
          continue;
        }
        report({ runId, itemId: item.itemId, state: 'running' });
        await sleep(latencyMs);
        const result = decide(item, overrides, fault);
        results.push(result);
        report({
          runId,
          itemId: item.itemId,
          state: result.status,
          ...(result.measuredFreedBytes === undefined
            ? {}
            : { measuredFreedBytes: result.measuredFreedBytes }),
        });
      }
      if (disposed) return;
      const freed = (docker: boolean): number =>
        results.reduce((sum, result, index) => {
          const kind = items[index]?.kind;
          if (kind === undefined || (kind !== 'worktree') !== docker) return sum;
          return result.status === 'removed' ? sum + (result.measuredFreedBytes ?? 0) : sum;
        }, 0);
      activeRun = null;
      emit('cleanup:result', {
        runId,
        results,
        worktreeFreedBytes: freed(false),
        dockerReclaimedBytes: freed(true),
      });
    });
    return runId;
  }

  // ---- chat ---------------------------------------------------------------------------------

  function startChat(text: string): string {
    const messageId = nextId('msg');
    const state = { aborted: false, finished: false };
    chats.set(messageId, state);

    background(async () => {
      const step = async (): Promise<boolean> => {
        await sleep(latencyMs);
        return !disposed && !state.aborted;
      };
      emit('chat:event', { type: 'message_start', messageId });
      if (!(await step())) return finishChat(messageId, state);
      emit('chat:event', {
        type: 'text_delta',
        messageId,
        text: `Looking through your worktrees for "${text.slice(0, 60)}". `,
      });
      if (!(await step())) return finishChat(messageId, state);
      emit('chat:event', {
        type: 'tool_use',
        messageId,
        toolUseId: 'toolu_1',
        name: 'list_worktrees',
      });
      if (!(await step())) return finishChat(messageId, state);
      emit('chat:event', { type: 'tool_result', messageId, toolUseId: 'toolu_1', ok: true });

      const safe = dataset.worktrees
        .filter((w) => w.safety.verdict === 'Safe' && w.safety.removable)
        .slice(0, 3);
      const reclaim = safe.reduce((sum, w) => sum + (w.sizeBytes ?? 0), 0);
      if (!(await step())) return finishChat(messageId, state);
      if (safe.length === 0) {
        emit('chat:event', {
          type: 'text_delta',
          messageId,
          text: 'Nothing here is safe to remove right now.',
        });
      } else {
        emit('chat:event', {
          type: 'text_delta',
          messageId,
          text: `${plural(safe.length, 'worktree')} are merged and safe to remove, about ${(reclaim / 1e9).toFixed(1)} GB. `,
        });
        const created = createPlan(
          safe.map((w) => w.itemId),
          'remove',
        );
        if (created.ok) {
          if (!(await step())) return finishChat(messageId, state);
          emit('chat:event', { type: 'plan', messageId, planId: created.value.planId });
        }
      }
      if (!(await step())) return finishChat(messageId, state);
      finishChat(messageId, state);
    });
    return messageId;
  }

  function finishChat(messageId: string, state: { finished: boolean }): void {
    state.finished = true;
    if (!disposed) emit('chat:event', { type: 'done', messageId });
  }

  // ---- handlers -----------------------------------------------------------------------------

  const lookupWorktree = (itemId: string): WorktreeItem | null => {
    const item = catalog.get(itemId);
    return item && isWorktree(item) ? item : null;
  };
  const lookupDocker = (itemId: string): DockerItem | null => {
    const item = catalog.get(itemId);
    return item && !isWorktree(item) ? item : null;
  };

  const summaryState = (itemId: string): IpcResult<SummaryState> => {
    const item = catalog.get(itemId);
    if (!item) return failure('NOT_FOUND', 'That item is not in the current scan.');
    if (authBlocked) return success({ state: 'unavailable', reason: 'auth_required' });
    const scenario = options.summaries ?? 'ready';
    if (scenario === 'ready') return success(summaryFor(item, now()));
    if (scenario === 'pending') return success({ state: 'pending' });
    return success({ state: 'unavailable', reason: scenario });
  };

  const toolsStatus = (): ToolsStatus => {
    const dockerFound = (options.docker ?? 'ok') !== 'not_installed';
    return {
      git: { found: true, path: '/usr/bin/git', version: '2.47.1', compatible: true },
      docker: dockerFound
        ? { found: true, path: '/usr/local/bin/docker', version: '27.4.0', compatible: true }
        : { found: false, path: null, version: null, compatible: false },
      claude: {
        found: true,
        path: '/usr/local/bin/claude',
        version: '2.1.400',
        compatible: true,
        requiredVersion: '2.1.311',
        recommendedVersion: '2.1.337',
      },
    };
  };

  const handlers: Handlers = {
    'scan:start': ({ force }) => {
      if (scan.running) return success({ status: 'already_running' as const });
      if (!force && scan.result?.final === true && scan.result.error === undefined) {
        const cached = scan.result;
        background(async () => {
          await sleep(latencyMs);
          if (!disposed) emit('scan:result', cached);
        });
        return success({ status: 'cached' as const });
      }
      scanGeneration += 1;
      scan.running = true;
      scan.cancelled = false;
      background(runScan);
      return success({ status: 'started' as const });
    },
    'scan:cancel': () => {
      const wasRunning = scan.running && !scan.cancelled;
      if (wasRunning) scan.cancelled = true;
      return success({ cancelled: wasRunning });
    },
    'scan:current': () =>
      success({ running: scan.running, progress: scan.progress, result: scan.result }),
    'worktree:details': (itemId) => {
      const item = lookupWorktree(itemId);
      if (!item) return failure('NOT_FOUND', 'That worktree is not in the current scan.');
      return success({ item, tree: dataset.trees[itemId] ?? null });
    },
    'docker:details': (itemId) => {
      const item = lookupDocker(itemId);
      if (!item) return failure('NOT_FOUND', 'That Docker item is not in the current scan.');
      return success({ item, usedBy: item.meta.referencedByContainers ?? [] });
    },
    'summary:get': summaryState,
    'summary:regenerate': summaryState,
    'settings:get': () =>
      success({ ...settings, suggestedRoots: [DEV_ROOT, '/Users/mike/Projects'] }),
    'settings:set': (patch) => {
      settings = { ...settings, ...patch };
      return success({ ...settings, suggestedRoots: [DEV_ROOT, '/Users/mike/Projects'] });
    },
    'auth:status': () => success({ state: auth === 'signed_out' ? 'signed_out' : 'signed_in' }),
    'tools:status': () => success(toolsStatus()),
    'plan:create': ({ itemIds, action }) => {
      // Main refuses to plan while a scan or a cleanup holds the operation lock.
      if (scan.running || activeRun) return failure('BUSY', 'A scan or cleanup is running.', true);
      return createPlan(itemIds, action);
    },
    'plan:get': (planId) => {
      const opened = openPlan(planId);
      if ('error' in opened) return opened.error;
      return success({ ...opened.record.plan, stale: false });
    },
    'plan:confirm': ({ planId, planHash, overrides, typedConfirms }) => {
      const opened = openPlan(planId);
      if ('error' in opened) return opened.error;
      const { plan } = opened.record;
      if (planHash !== plan.planHash) {
        return failure('PLAN_HASH_MISMATCH', 'The plan changed since it was shown.');
      }
      const ids = new Set(plan.items.map((i) => i.itemId));
      if (overrides.some((id) => !ids.has(id))) {
        return failure('VALIDATION_FAILED', 'An override names an item that is not in the plan.');
      }
      for (const item of plan.items) {
        if (
          item.evaluation.needsTypedConfirm &&
          typedConfirms[item.itemId] !== item.expectedTypedName
        ) {
          return failure(
            'TYPED_CONFIRM_MISMATCH',
            `The typed name for ${item.label} does not match.`,
          );
        }
      }
      const confirmationToken = nextId('token');
      tokens.set(confirmationToken, {
        planId,
        issuedAt: now(),
        overrides: new Set(overrides),
        used: false,
      });
      return success({ confirmationToken });
    },
    'cleanup:execute': ({ planId, confirmationToken }) => {
      // A scan holds the lock: main answers BUSY before any plan or token check (token unused).
      if (scan.running) return failure('BUSY', 'A scan is running.', true);
      const opened = openPlan(planId);
      if ('error' in opened) return opened.error;
      const token = tokens.get(confirmationToken);
      if (
        !token ||
        token.planId !== planId ||
        token.used ||
        now() - token.issuedAt > CONFIRMATION_TOKEN_TTL_MS
      ) {
        return failure('TOKEN_INVALID', 'The confirmation is no longer valid. Confirm again.');
      }
      if (activeRun) return failure('BUSY', 'A cleanup is already running.', true);
      token.used = true;
      return success({ runId: startRun(opened.record, token.overrides) });
    },
    'cleanup:current': () =>
      success(
        activeRun ? { runId: activeRun.runId, progress: [...activeRun.progress.values()] } : null,
      ),
    'cleanup:cancel': () => {
      if (!activeRun || activeRun.cancelled) return success({ cancelled: false });
      activeRun.cancelled = true;
      return success({ cancelled: true });
    },
    'chat:send': ({ text }) => {
      if (authBlocked) return failure('AUTH_REQUIRED', 'Sign in to Claude to use chat.');
      return success({ messageId: startChat(text) });
    },
    'chat:abort': ({ messageId }) => {
      const state = chats.get(messageId);
      if (!state || state.finished || state.aborted) return success({ aborted: false });
      state.aborted = true;
      return success({ aborted: true });
    },
    'dialog:pickDirectory': () =>
      success({ path: options.pickDirectory === undefined ? DEV_ROOT : options.pickDirectory }),
    'shell:openExternal': () => success({ opened: true }),
    'system:openPrivacySettings': () => success({ opened: true }),
    // There is no process to end in a browser or a test; callers spy on systemQuit.
    'system:quit': () => success({ requested: true as const }),
  };

  async function call<C extends InvokeChannel>(
    channel: C,
    rawArgs: unknown,
  ): Promise<IpcResult<InvokeResult<C>>> {
    await (latencyMs > 0 ? sleep(latencyMs) : Promise.resolve());
    const args = IPC_INVOKE[channel].args.safeParse(rawArgs);
    if (!args.success) return failure('VALIDATION_FAILED', 'The request arguments are invalid.');
    const outcome = await (handlers[channel] as Handler<C>)(args.data as InvokeArgs<C>);
    // Throws a ZodError when a handler or fixture produced something the contract forbids.
    const parsed = RESULT_SCHEMAS[channel].parse(outcome);
    return parsed as IpcResult<InvokeResult<C>>;
  }

  const client: CduApi = {
    scanStart: (args) => call('scan:start', args),
    scanCancel: () => call('scan:cancel', undefined),
    scanCurrent: () => call('scan:current', undefined),
    worktreeDetails: (args) => call('worktree:details', args),
    dockerDetails: (args) => call('docker:details', args),
    summaryGet: (args) => call('summary:get', args),
    summaryRegenerate: (args) => call('summary:regenerate', args),
    settingsGet: () => call('settings:get', undefined),
    settingsSet: (args) => call('settings:set', args),
    authStatus: () => call('auth:status', undefined),
    toolsStatus: () => call('tools:status', undefined),
    planCreate: (args) => call('plan:create', args),
    planGet: (args) => call('plan:get', args),
    planConfirm: (args) => call('plan:confirm', args),
    cleanupExecute: (args) => call('cleanup:execute', args),
    cleanupCurrent: () => call('cleanup:current', undefined),
    cleanupCancel: () => call('cleanup:cancel', undefined),
    chatSend: (args) => call('chat:send', args),
    chatAbort: (args) => call('chat:abort', args),
    dialogPickDirectory: () => call('dialog:pickDirectory', undefined),
    shellOpenExternal: (args) => call('shell:openExternal', args),
    systemOpenPrivacySettings: () => call('system:openPrivacySettings', undefined),
    systemQuit: () => call('system:quit', undefined),
    onScanProgress: subscribe('scan:progress'),
    onScanResult: subscribe('scan:result'),
    onCleanupProgress: subscribe('cleanup:progress'),
    onCleanupResult: subscribe('cleanup:result'),
    onChatEvent: subscribe('chat:event'),
  };

  return {
    ...client,
    dispose: () => {
      disposed = true;
      listeners.clear();
    },
  };
}
