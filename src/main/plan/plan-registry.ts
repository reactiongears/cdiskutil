// The plan registry (spec 3.2, 3.3, 5.1): plan:create and plan:get.
//
// The renderer sends only ItemIds and an action. Every id is resolved through main's scan
// registry; paths, argv, fingerprints and loss wording are all derived here. A stored plan is
// immutable: its planHash (sha256 of canonical JSON) is what plan:confirm binds a token to.
//
// Lifecycle: plans expire PLAN_TTL_MS after creation (plan:get then answers PLAN_EXPIRED), turn
// stale when a scan completes (plan:confirm then answers PLAN_STALE), and at most MAX_LIVE_PLANS
// are kept (the oldest is evicted). Nothing in this module mutates anything on disk or in Docker:
// the only I/O is a fresh `docker system df` for bulk actions and the read-only build-dir listing.
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { evaluateSafety } from '@lib/safety/evaluate-safety';
import { parseDfSummary, type Reclaimable } from '@lib/docker/parse-docker';
import {
  MAX_LIVE_PLANS,
  PLAN_TTL_MS,
  resolveAction,
  type CleanupAction,
  type CleanupPlan,
  type FreshStatus,
  type PlanItem,
  type PlanItemKind,
  type SafetyEvaluation,
} from '@shared/contracts';
import { DOCKER_CONTEXT_NAME_RE, isCleanAbsolutePath } from '@node/exec/command-policy';
import { runRead } from '@node/exec/run-command';
import {
  listBuildDirCandidates as listCandidates,
  type BuildDirCandidate,
} from '@node/fs/build-dir-candidates';
import { IpcError } from '../ipc/gateway';
import type { OperationLock } from '../operation-lock';
import { hasDatabaseSignal } from '../scan/scan-cache-rows';
import type {
  RegisteredDocker,
  RegisteredItem,
  RegisteredWorktree,
  ScanRegistry,
} from '../scan/scan-registry';
import type { ScanService } from '../scan/scan-service';
import {
  ArgvBuildError,
  dockerRemovalArgv,
  gitBranchDeleteArgv,
  isDeletableBranchName,
  requiredForceCount,
  worktreeRemovalArgv,
} from './argv';
import { requiredControlsFor } from './control-labels';

const MAX_DELETE_PATHS = 200;
const TOMBSTONE_MAX = 200;
const BUILD_DIR_BATCH = 8;
const LABEL_MAX = 1000;

export interface PlanRegistryDeps {
  registry: ScanRegistry;
  lock: Pick<OperationLock, 'heldBy'>;
  scan: Pick<ScanService, 'isScanning' | 'onScanCompleted' | 'current'>;
  /**
   * A fresh `docker system df` reclaimable summary for the pinned context; null when the call
   * failed. See createDockerReclaimableReader.
   */
  readDockerReclaimable: (context: string) => Promise<Reclaimable | null>;
  /** Qualified build-dir candidates of a worktree root. See createBuildDirLister. */
  listBuildDirCandidates: (root: string) => Promise<readonly BuildDirCandidate[]>;
  /**
   * Resolves a worktree's absolute, real git common dir (read-only `rev-parse
   * --git-common-dir`); null when it cannot. Used when the scan stored an empty one. Without
   * it such a worktree is blocked with repo_unresolved.
   */
  resolveRepoCommonDir?: (realpath: string) => Promise<string | null>;
  now?: () => number;
  newPlanId?: () => string;
}

export interface PlanCreateRequest {
  itemIds: readonly string[];
  action: CleanupAction;
}

interface StoredPlan {
  readonly plan: Readonly<Omit<CleanupPlan, 'stale'>>;
  readonly action: CleanupAction;
  stale: boolean;
}

// ---------------------------------------------------------------------------------------
// Hashing

/** JSON with object keys sorted at every depth; undefined object members are omitted. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('non-finite number in plan');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => (v === undefined ? 'null' : canonicalJson(v))).join(',')}]`;
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record)
      .filter((k) => record[k] !== undefined)
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(record[k])}`).join(',')}}`;
  }
  throw new TypeError(`cannot hash a ${typeof value}`);
}

/** sha256 (hex) of the canonical JSON of the plan body: its id and items. */
export function computePlanHash(body: { planId: string; items: readonly PlanItem[] }): string {
  return createHash('sha256')
    .update(canonicalJson({ planId: body.planId, items: body.items }))
    .digest('hex');
}

// ---------------------------------------------------------------------------------------
// Item building

function planKind(entry: RegisteredItem): PlanItemKind {
  return entry.kind === 'worktree' ? 'worktree' : `docker_${entry.dockerKind}`;
}

/** A worktree whose repository could not be resolved: blocked, with a reason the UI shows. */
function repoUnresolved(evaluation: SafetyEvaluation): SafetyEvaluation {
  return {
    ...failClosed(evaluation),
    reasons: ['repo_unresolved', ...evaluation.reasons.filter((r) => r !== 'repo_unresolved')],
  };
}

/** A plan item that cannot be turned into a valid command is kept, but blocked. */
function failClosed(evaluation: SafetyEvaluation): SafetyEvaluation {
  return {
    removable: false,
    needsOverride: false,
    needsTypedConfirm: false,
    verdict: 'Keep',
    tile: 'unknown',
    reasons: evaluation.reasons,
  };
}

function worktreeFresh(entry: RegisteredWorktree): FreshStatus {
  const item = entry.item;
  return {
    kind: 'worktree',
    ...item.flags,
    operationInProgress: item.operationInProgress !== null,
    volumeMounted: !item.safety.reasons.includes('volume_unmounted'),
  };
}

function worktreeLabel(entry: RegisteredWorktree): string {
  const item = entry.item;
  const head = item.branch ?? `detached ${item.headSha.slice(0, 7)}`;
  return `${item.repo} · ${head}`.slice(0, LABEL_MAX);
}

function sumBuildDirs(entry: RegisteredWorktree, only: ReadonlySet<string> | null): number {
  return entry.item.buildDirs
    .filter((d) => only === null || only.has(d.path))
    .reduce((sum, d) => sum + d.sizeBytes, 0);
}

function isUsableRoot(p: string): boolean {
  return isCleanAbsolutePath(p) && p !== '/';
}

export function createPlanRegistry(deps: PlanRegistryDeps): PlanRegistry {
  return new PlanRegistry(deps);
}

export class PlanRegistry {
  private readonly now: () => number;
  private readonly newPlanId: () => string;
  /** Insertion order is creation order, so the first key is the oldest plan. */
  private readonly plans = new Map<string, StoredPlan>();
  /** Ids of expired or evicted plans, so plan:get can say PLAN_EXPIRED instead of NOT_FOUND. */
  private readonly tombstones = new Set<string>();
  private readonly invalidationListeners = new Set<() => void>();
  private readonly unsubscribe: () => void;
  /** Bumped on every completed scan; a plan built across a bump is stored stale. */
  private generation = 0;

  constructor(private readonly deps: PlanRegistryDeps) {
    this.now = deps.now ?? Date.now;
    this.newPlanId = deps.newPlanId ?? randomUUID;
    this.unsubscribe = deps.scan.onScanCompleted(() => this.invalidateAll());
  }

  dispose(): void {
    this.unsubscribe();
    this.invalidationListeners.clear();
  }

  /** Called when every plan turned stale (a scan completed). */
  onInvalidated(listener: () => void): () => void {
    this.invalidationListeners.add(listener);
    return () => this.invalidationListeners.delete(listener);
  }

  /** Marks every stored plan stale. Runs on scan completion. */
  invalidateAll(): void {
    this.generation += 1;
    for (const stored of this.plans.values()) stored.stale = true;
    for (const listener of [...this.invalidationListeners]) listener();
  }

  // ---- plan:create

  async create(request: PlanCreateRequest): Promise<{ planId: string }> {
    this.assertNotBusy();
    const generation = this.generation;

    // Resolve every id before any I/O: unknown ids and inapplicable actions fail the whole plan.
    const resolved = [...new Set(request.itemIds)].map((itemId) => {
      const entry = this.deps.registry.get(itemId);
      if (entry === undefined) {
        throw new IpcError('NOT_FOUND', 'An item in the plan is not in the latest scan');
      }
      const kind = planKind(entry);
      const action = resolveAction(request.action, kind);
      if (action === null) {
        throw new IpcError(
          'ACTION_NOT_APPLICABLE',
          'Clearing build folders applies to worktrees only',
        );
      }
      return { entry, kind, action };
    });
    if (resolved.length === 0) throw new IpcError('VALIDATION_FAILED', 'The plan has no items');

    const context = this.dockerContext();
    let reclaimable: Reclaimable | null = null;
    if (context !== null && resolved.some((r) => r.kind === 'docker_action')) {
      reclaimable = await this.deps.readDockerReclaimable(context).catch(() => null);
      if (reclaimable === null) {
        throw new IpcError(
          'DOCKER_UNAVAILABLE',
          'Docker did not report how much it can reclaim. Try again.',
          true,
        );
      }
    }

    const items: PlanItem[] = [];
    for (let i = 0; i < resolved.length; i += BUILD_DIR_BATCH) {
      const batch = resolved.slice(i, i + BUILD_DIR_BATCH);
      items.push(
        ...(await Promise.all(
          batch.map(({ entry, kind, action }) =>
            entry.kind === 'worktree'
              ? this.buildWorktreeItem(entry, action)
              : Promise.resolve(this.buildDockerItem(entry, kind, context, reclaimable)),
          ),
        )),
      );
    }

    const planId = this.newPlanId();
    const planHash = computePlanHash({ planId, items });
    const plan = deepFreeze({ planId, planHash, items, expiresAt: this.now() + PLAN_TTL_MS });
    this.sweep();
    while (this.plans.size >= MAX_LIVE_PLANS) {
      const oldest = this.plans.keys().next().value as string;
      this.plans.delete(oldest);
      this.tombstone(oldest);
    }
    // A scan that completed while this plan was being built already made it out of date.
    this.plans.set(planId, { plan, action: request.action, stale: generation !== this.generation });
    return { planId };
  }

  // ---- plan:get and confirmation lookups

  /** plan:get. NOT_FOUND for an unknown id, PLAN_EXPIRED once it expired or was evicted. */
  get(planId: string): CleanupPlan {
    const stored = this.lookup(planId);
    return structuredClone({ ...stored.plan, stale: stored.stale });
  }

  /**
   * The stored plan, only while it can still be confirmed or executed: NOT_FOUND, PLAN_EXPIRED
   * or PLAN_STALE otherwise. The returned object is deeply frozen.
   */
  requireConfirmable(planId: string): Readonly<Omit<CleanupPlan, 'stale'>> {
    const stored = this.lookup(planId);
    if (stored.stale) {
      throw new IpcError('PLAN_STALE', 'Plan is out of date. Re-plan after the rescan.');
    }
    return stored.plan;
  }

  /** The action a plan was created with (for the executor). */
  actionOf(planId: string): CleanupAction {
    return this.lookup(planId).action;
  }

  // ---- internals

  private assertNotBusy(): void {
    if (this.deps.scan.isScanning() || this.deps.lock.heldBy() !== null) {
      throw new IpcError('BUSY', 'A scan or cleanup is running. Try again when it finishes.', true);
    }
  }

  private lookup(planId: string): StoredPlan {
    this.sweep();
    const stored = this.plans.get(planId);
    if (stored !== undefined) return stored;
    if (this.tombstones.has(planId)) {
      throw new IpcError('PLAN_EXPIRED', 'This plan has expired. Review the items again.');
    }
    throw new IpcError('NOT_FOUND', 'No such plan');
  }

  /** Moves expired plans to the tombstones. */
  private sweep(): void {
    const now = this.now();
    for (const [planId, stored] of this.plans) {
      if (now >= stored.plan.expiresAt) {
        this.plans.delete(planId);
        this.tombstone(planId);
      }
    }
  }

  private tombstone(planId: string): void {
    this.tombstones.add(planId);
    if (this.tombstones.size > TOMBSTONE_MAX) {
      const oldest = this.tombstones.values().next().value as string;
      this.tombstones.delete(oldest);
    }
  }

  /** The pinned docker context of the latest scan, or null when Docker was not usable. */
  private dockerContext(): string | null {
    const docker = this.deps.scan.current().result?.docker;
    if (docker === undefined || docker.state !== 'ok') return null;
    const name = docker.contextName;
    return name !== null && DOCKER_CONTEXT_NAME_RE.test(name) ? name : null;
  }

  private async buildWorktreeItem(
    entry: RegisteredWorktree,
    action: CleanupAction,
  ): Promise<PlanItem> {
    const item = entry.item;
    let evaluation = evaluateSafety(item, worktreeFresh(entry), action);
    let argv: string[][] = [];
    let deletePaths: string[] | undefined;
    let sizeBytes: number | null = item.sizeBytes;

    if (action === 'clear_build_dirs') {
      deletePaths = [];
      sizeBytes = sumBuildDirs(entry, null);
      if (evaluation.removable) {
        try {
          if (!isUsableRoot(entry.realpath)) throw new ArgvBuildError('bad worktree root');
          const candidates = await this.deps.listBuildDirCandidates(entry.realpath);
          const relPaths = new Set<string>();
          for (const c of candidates) {
            const abs = path.join(entry.realpath, c.path);
            if (!isCleanAbsolutePath(abs) || !abs.startsWith(`${entry.realpath}/`)) continue;
            if (relPaths.has(c.path) || deletePaths.length >= MAX_DELETE_PATHS) continue;
            relPaths.add(c.path);
            deletePaths.push(abs);
          }
          sizeBytes = sumBuildDirs(entry, relPaths);
        } catch {
          evaluation = failClosed(evaluation);
          deletePaths = [];
        }
      }
    } else if (evaluation.removable) {
      const commonDir = await this.commonDirOf(entry);
      if (commonDir === null) {
        evaluation = repoUnresolved(evaluation);
      } else {
        try {
          argv = [
            worktreeRemovalArgv(
              commonDir,
              entry.realpath,
              evaluation.reasons,
              requiredForceCount(evaluation.reasons),
            ),
          ];
          // A branch that cannot be named safely is left alone; the sheet shows exactly what runs.
          if (
            action === 'remove_with_branch' &&
            item.branch !== null &&
            !item.flags.detached &&
            isDeletableBranchName(item.branch)
          ) {
            argv.push(gitBranchDeleteArgv(commonDir, item.branch));
          }
        } catch {
          evaluation = failClosed(evaluation);
          argv = [];
        }
      }
    }

    const details = {
      dirtyFileCount: item.dirtyFileCount,
      unpushed: item.flags.unpushed,
      operationInProgress: item.operationInProgress,
      headSha: item.headSha,
    };
    return {
      itemId: entry.itemId,
      kind: 'worktree',
      label: worktreeLabel(entry),
      path: item.path,
      sizeBytes,
      evaluation,
      argv,
      ...(deletePaths === undefined ? {} : { deletePaths }),
      fingerprint: entry.fingerprint,
      requiredControls: requiredControlsFor(evaluation, details, undefined),
    };
  }

  /**
   * The repo's git common dir: the scanned one, else resolved now (read-only). null when it
   * cannot be resolved to a clean absolute path; the executor's fresh read must later agree.
   */
  private async commonDirOf(entry: RegisteredWorktree): Promise<string | null> {
    if (entry.repoCommonDir !== '') return entry.repoCommonDir;
    const resolve = this.deps.resolveRepoCommonDir;
    if (resolve === undefined) return null;
    try {
      const dir = await resolve(entry.realpath);
      return dir !== null && isUsableRoot(dir) ? dir : null;
    } catch {
      return null;
    }
  }

  private buildDockerItem(
    entry: RegisteredDocker,
    kind: PlanItemKind,
    context: string | null,
    reclaimable: Reclaimable | null,
  ): PlanItem {
    const item = entry.item;
    let evaluation = evaluateSafety(
      item,
      {
        kind: 'docker',
        dockerKind: entry.dockerKind,
        inUse: item.inUse,
        databaseSignal: hasDatabaseSignal(item),
        daemonOk: context !== null,
      },
      'remove',
    );
    let argv: string[][] = [];
    if (evaluation.removable && context !== null) {
      try {
        argv = [dockerRemovalArgv(context, entry.dockerKind, entry.dockerId)];
      } catch {
        evaluation = failClosed(evaluation);
      }
    } else if (evaluation.removable) {
      evaluation = failClosed(evaluation);
    }

    let sizeBytes = item.sizeBytes;
    let reclaimableBytes: number | undefined;
    if (entry.dockerKind === 'action') {
      const fresh =
        entry.dockerId === 'builder-prune'
          ? reclaimable?.builderCacheBytes
          : entry.dockerId === 'image-prune'
            ? reclaimable?.imagesBytes
            : undefined;
      reclaimableBytes = fresh ?? undefined;
      sizeBytes = fresh ?? null;
    }

    const expectedTypedName =
      evaluation.removable && evaluation.needsTypedConfirm ? entry.dockerId : undefined;
    return {
      itemId: entry.itemId,
      kind,
      label: item.name.slice(0, LABEL_MAX),
      path: entry.dockerId,
      sizeBytes,
      evaluation,
      argv,
      fingerprint: entry.fingerprint,
      ...(expectedTypedName === undefined ? {} : { expectedTypedName }),
      ...(reclaimableBytes === undefined ? {} : { reclaimableBytes }),
      requiredControls: requiredControlsFor(evaluation, null, expectedTypedName),
    };
  }
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

// ---------------------------------------------------------------------------------------
// Default readers for the composition root

export type RunReadFn = typeof runRead;

/** Reads `docker --context <ctx> system df --format '{{json .}}'` and parses the reclaimable sizes. */
export function createDockerReclaimableReader(opts: {
  getDockerPath: () => string | null;
  run?: RunReadFn;
  timeoutMs?: number;
}): (context: string) => Promise<Reclaimable | null> {
  const run = opts.run ?? runRead;
  return async (context) => {
    const binaryPath = opts.getDockerPath();
    if (binaryPath === null || !DOCKER_CONTEXT_NAME_RE.test(context)) return null;
    try {
      const res = await run(
        'docker',
        ['--context', context, 'system', 'df', '--format', '{{json .}}'],
        {
          binaryPath,
          pinnedContext: context,
          ...(opts.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs }),
        },
      );
      if (res.timedOut || res.exitCode !== 0) return null;
      const summary = parseDfSummary(res.stdout);
      return summary.builderCacheBytes === null && summary.imagesBytes === null ? null : summary;
    } catch {
      return null;
    }
  };
}

/** listBuildDirCandidates bound to the located git binary (read-only). */
export function createBuildDirLister(opts: {
  getGitPath: () => string | null;
  run?: RunReadFn;
}): (root: string) => Promise<BuildDirCandidate[]> {
  const run = opts.run ?? runRead;
  return async (root) => {
    const binaryPath = opts.getGitPath();
    if (binaryPath === null) throw new Error('git not found');
    return listCandidates(root, { runRead: (argv) => run('git', argv, { binaryPath }) });
  };
}
