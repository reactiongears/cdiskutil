// The cleanup executor (spec 5.1, 5.2): the only code path that deletes user data.
//
// cleanup:execute takes the OperationLock first (BUSY while a scan or another cleanup runs; the
// token is then left unconsumed), then consumes the confirmation token, then mints the run's
// ExecutionPermit from the consumed grant. The permit is revoked and the lock released in
// `finally`, whatever happens. This file is the only importer of runMutating and
// createExecutionPermit (cdu/import-boundaries, tests/invariants/source-invariants.test.ts).
//
// Nothing confirmed at plan time is trusted at execute time. Before each item:
//   - a plan-blocked item, or one lacking its token-bound override / typed confirmation, is
//     skipped (skipped_blocked, not_confirmed) with zero reads or exec calls;
//   - worktrees: the repo is re-read (`git worktree list --porcelain -z` and fresh status),
//     the item is located by realpath, its fingerprint (HEAD, flags, dirty count, operation in
//     progress) must equal the confirmed one, primary-ness is re-checked with
//     `rev-parse --git-dir --git-common-dir`, and evaluateSafety runs again on the fresh state;
//   - Docker: the pinned context name and daemon ID are re-verified once before any Docker
//     item (the plan fingerprint does not cover them; a mismatch skips every Docker item), then
//     each id is re-resolved by inspect and its users are read again;
//   - the argv is rebuilt from fresh facts with argv.ts and must deep-equal PlanItem.argv. The
//     --force count comes only from a token-bound override;
//   - a worktree that is already gone (an earlier item's `worktree prune` drops every missing
//     entry of the repo) still gets its confirmed `branch -d`, but only after a fresh ref read
//     shows the branch at the confirmed HEAD and checked out nowhere.
// Any doubt skips the item. Items run serially: worktrees grouped per repo, then Docker
// containers, images, volumes and bulk actions. A failed, partial or already-gone item never
// stops the run; cancel stops after the current item and never signals a running child.
import { randomUUID } from 'node:crypto';
import { lstat, statfs } from 'node:fs/promises';
import path from 'node:path';
import { evaluateSafety } from '@lib/safety/evaluate-safety';
import {
  resolveAction,
  STDERR_SUMMARY_MAX,
  type CleanupAction,
  type CleanupPlan,
  type CleanupProgress,
  type CleanupRunResult,
  type DockerItemKind,
  type ExecReason,
  type ExecResult,
  type ExecStatus,
  type PlanItem,
  type SafetyEvaluation,
  type Settings,
  type WorktreeItem,
} from '@shared/contracts';
import { runRead, type CommandResult } from '@node/exec/run-command';
import {
  readRepoWorktrees,
  RepoReadError,
  toFreshStatus,
  type ReadWorktreeContext,
  type RepoWorktreeState,
  type WorktreeGitState,
} from '@node/git/read-worktree-state';
import { sizeWalk } from '@node/fs/size-walk';
import type { CacheStore } from '../cache/cache-store';
import { IpcError } from '../ipc/gateway';
import type { OperationLock } from '../operation-lock';
import {
  ArgvBuildError,
  dockerRemovalArgv,
  executionForceCount,
  gitBranchDeleteArgv,
  isDeletableBranchName,
  worktreeRemovalArgv,
} from '../plan/argv';
import type { ConfirmationGrant, ConfirmationService } from '../plan/confirmation';
import { computePlanHash, type PlanRegistry } from '../plan/plan-registry';
import { hasDatabaseSignal } from '../scan/scan-cache-rows';
import type {
  RegisteredDocker,
  RegisteredItem,
  RegisteredWorktree,
  ScanRegistry,
} from '../scan/scan-registry';
import type { CleanupScanUpdate, ToolPaths } from '../scan/scan-service';
import { clearBuildDirs, type ClearBuildDirsResult } from './build-dirs';
import {
  parseReclaimedSpace,
  resolveDockerItem,
  verifyDaemon,
  type PinnedDaemon,
} from './docker-recheck';
import { createExecutionPermit, revokePermit, type ExecutionPermit } from './execution-permit';
import { runMutating } from './run-mutating';

// ---------------------------------------------------------------------------------------
// Public surface

export interface CleanupExecutorLogger {
  warn(message: string, meta?: Record<string, unknown>): void;
}

export interface CleanupExecutorDeps {
  lock: OperationLock;
  confirmations: Pick<ConfirmationService, 'consumeToken'>;
  plans: Pick<PlanRegistry, 'requireConfirmable' | 'actionOf'>;
  registry: ScanRegistry;
  cache: Pick<CacheStore, 'appendAudit' | 'invalidateWorktreeScans' | 'invalidateDockerItems'>;
  getToolPaths: () => ToolPaths | Promise<ToolPaths>;
  getSettings: () => Pick<Settings, 'staleDays'>;
  /** The daemon the latest scan pinned (scan.current().result?.docker). */
  getPinnedDaemon: () => PinnedDaemon | null;
  emitProgress: (progress: CleanupProgress) => void;
  emitResult: (result: CleanupRunResult) => void;
  /**
   * Drops removed items from (and updates cleared worktrees in) the current scan result, which
   * the scan service re-emits as scan:result. See ScanService.applyCleanupResult.
   */
  applyToScan: (update: CleanupScanUpdate) => void;
  now?: () => number;
  newRunId?: () => string;
  logger?: CleanupExecutorLogger;
  /** Test seams; all default to the production read paths. */
  readRepo?: (repoDir: string, ctx: ReadWorktreeContext) => Promise<RepoWorktreeState>;
  /** Root under which external volumes mount; defaults to /Volumes. */
  volumesRoot?: string;
  homeDir?: string;
}

export interface CleanupCurrent {
  runId: string;
  progress: CleanupProgress[];
}

export interface StartedRun {
  runId: string;
  /** Settles with the run's result after the lock is released; never rejects. */
  done: Promise<CleanupRunResult>;
}

export function createCleanupExecutor(deps: CleanupExecutorDeps): CleanupExecutor {
  return new CleanupExecutor(deps);
}

// ---------------------------------------------------------------------------------------
// Helpers

const DOCKER_ORDER: readonly DockerItemKind[] = ['container', 'image', 'volume', 'action'];
const AUDIT_ARGV_MAX = 8192;
const AUDIT_RESULT_MAX = 256;

function argvEqual(a: readonly (readonly string[])[], b: readonly (readonly string[])[]): boolean {
  return (
    a.length === b.length &&
    a.every((cmd, i) => {
      const other = b[i];
      return (
        other !== undefined && cmd.length === other.length && cmd.every((t, k) => t === other[k])
      );
    })
  );
}

/** One short line from a command's stderr: error lines first, control characters removed. */
export function summarizeStderr(stderr: string): string | undefined {
  const clean = stderr
    // eslint-disable-next-line no-control-regex
    .replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x09\x0b-\x1f\x7f]/g, ' ');
  const lines = clean
    .split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter((l) => l.length > 0 && !/^hint:/i.test(l));
  if (lines.length === 0) return undefined;
  const errors = lines.filter((l) => /^(fatal|error)\b/i.test(l));
  const text = (errors.length > 0 ? errors : lines).slice(0, 3).join('; ');
  return text.length <= STDERR_SUMMARY_MAX ? text : `${text.slice(0, STDERR_SUMMARY_MAX - 1)}…`;
}

function blockedReason(evaluation: Pick<SafetyEvaluation, 'reasons'>): ExecReason {
  const reasons = evaluation.reasons;
  if (reasons.includes('primary')) return 'primary';
  if (reasons.includes('volume_unmounted')) return 'unmounted';
  if (reasons.includes('in_use') || reasons.includes('in_use_unknown')) return 'in_use';
  return 'blocked';
}

function errName(err: unknown): string {
  return err instanceof Error ? err.name : typeof err;
}

function clampBytes(n: number): number {
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function isAtOrUnder(p: string, dir: string): boolean {
  return p === dir || p.startsWith(`${dir}/`);
}

/**
 * The worktree item after the build dirs at `clearedRelPaths` (root-relative) were cleared:
 * those dirs (and any listed inside them) leave buildDirs, and their sizes come off sizeBytes
 * and the breakdown. Pure; sizes never go below 0.
 */
export function withBuildDirsCleared(
  item: WorktreeItem,
  clearedRelPaths: readonly string[],
): WorktreeItem {
  const gone = item.buildDirs.filter((d) => clearedRelPaths.some((c) => isAtOrUnder(d.path, c)));
  if (gone.length === 0) return item;
  // Count each cleared tree once: skip dirs nested inside another cleared dir.
  const tops = gone.filter((d) => !gone.some((o) => o !== d && isAtOrUnder(d.path, o.path)));
  const freed = tops.reduce((sum, d) => sum + d.sizeBytes, 0);
  const breakdown = item.breakdown.flatMap((e) => {
    if (tops.some((d) => isAtOrUnder(e.path, d.path))) return [];
    const inside = tops
      .filter((d) => isAtOrUnder(d.path, e.path))
      .reduce((sum, d) => sum + d.sizeBytes, 0);
    return [{ ...e, sizeBytes: clampBytes(e.sizeBytes - inside) }];
  });
  return {
    ...item,
    buildDirs: item.buildDirs.filter((d) => !gone.includes(d)),
    breakdown,
    sizeBytes: item.sizeBytes === null ? null : clampBytes(item.sizeBytes - freed),
  };
}

function isNotFound(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/** true when nothing exists at `p`; false when it exists or cannot be checked. */
async function pathIsGone(p: string): Promise<boolean> {
  try {
    await lstat(p);
    return false;
  } catch (err) {
    return isNotFound(err);
  }
}

/** Free bytes for the volume holding `p` (the nearest existing ancestor); null on failure. */
async function freeBytes(p: string): Promise<number | null> {
  let dir = p;
  for (let i = 0; i < 64; i++) {
    try {
      const st = await statfs(dir);
      return st.bavail * st.bsize;
    } catch (err) {
      if (!isNotFound(err)) return null;
      const parent = path.dirname(dir);
      if (parent === dir) return null;
      dir = parent;
    }
  }
  return null;
}

/** An ExecResult for the renderer; stderr is summarized and capped, bytes clamped. */
function result(
  itemId: string,
  status: ExecStatus,
  extra: { reason?: ExecReason; stderr?: string; freed?: number } = {},
): ExecResult {
  const out: ExecResult = { itemId, status };
  if (extra.reason !== undefined) out.reason = extra.reason;
  if (extra.stderr !== undefined) {
    const summary = summarizeStderr(extra.stderr);
    if (summary !== undefined) out.stderrSummary = summary;
  }
  if (extra.freed !== undefined) out.measuredFreedBytes = clampBytes(extra.freed);
  return out;
}

type CommandOutcome =
  | { kind: 'ran'; res: CommandResult }
  /** The gate threw (rejected argv, revoked permit, spawn failure) or the audit row failed. */
  | { kind: 'error' };

interface Run {
  readonly runId: string;
  readonly plan: Readonly<Omit<CleanupPlan, 'stale'>>;
  readonly action: CleanupAction;
  readonly grant: ConfirmationGrant;
  readonly permit: ExecutionPermit;
  readonly overrides: ReadonlySet<string>;
  /** Ordered by execution order; the snapshot cleanup:current returns. */
  readonly progress: Map<string, CleanupProgress>;
  readonly results: ExecResult[];
  cancelRequested: boolean;
  tools: ToolPaths;
  worktreeFreed: number;
  dockerReclaimed: number;
  /** clear_build_dirs: root-relative paths that are gone after the run, per worktree item. */
  readonly clearedBuildDirs: Map<string, string[]>;
}

// ---------------------------------------------------------------------------------------
// Executor

export class CleanupExecutor {
  private readonly now: () => number;
  private readonly newRunId: () => string;
  private active: Run | null = null;

  constructor(private readonly deps: CleanupExecutorDeps) {
    this.now = deps.now ?? Date.now;
    this.newRunId = deps.newRunId ?? randomUUID;
  }

  /**
   * cleanup:execute. Synchronous up to the point the run starts: BUSY when the lock is taken
   * (the token is not consumed), TOKEN_INVALID / PLAN_* from the token or plan checks. The
   * lock is held from here until the run's `finally`.
   */
  execute(request: { planId: string; confirmationToken: string }): StartedRun {
    const release = this.deps.lock.tryAcquire('cleanup');
    if (release === null) {
      throw new IpcError('BUSY', 'A scan or cleanup is running. Try again when it finishes.', true);
    }
    let run: Run;
    try {
      const grant = this.deps.confirmations.consumeToken(request.planId, request.confirmationToken);
      const plan = this.deps.plans.requireConfirmable(grant.planId);
      // The stored plan is frozen; re-hash it anyway so the grant binds exactly these items.
      if (
        plan.planId !== grant.planId ||
        plan.planHash !== grant.planHash ||
        computePlanHash({ planId: plan.planId, items: plan.items }) !== grant.planHash
      ) {
        throw new IpcError('TOKEN_INVALID', 'The confirmation is no longer valid. Confirm again.');
      }
      const action = this.deps.plans.actionOf(plan.planId);
      const runId = this.newRunId();
      const permit = createExecutionPermit(grant, runId);
      run = {
        runId,
        plan,
        action,
        grant,
        permit,
        overrides: new Set(grant.overrides),
        progress: new Map(),
        results: [],
        cancelRequested: false,
        tools: { gitPath: null, dockerPath: null },
        worktreeFreed: 0,
        dockerReclaimed: 0,
        clearedBuildDirs: new Map(),
      };
    } catch (err) {
      release();
      throw err;
    }

    this.active = run;
    const done = this.runAll(run).then(
      (value) => value,
      // runAll never rejects; this is a last line of defence.
      () => ({
        runId: run.runId,
        results: run.results,
        worktreeFreedBytes: 0,
        dockerReclaimedBytes: 0,
      }),
    );
    const finished = done.finally(() => {
      revokePermit(run.permit);
      if (this.active === run) this.active = null;
      release();
    });
    const settled = finished.then((value) => {
      this.safeEmit(() => this.deps.emitResult(value));
      return value;
    });
    return { runId: run.runId, done: settled };
  }

  /** cleanup:cancel. The current item finishes (no child is signalled); the rest are skipped. */
  cancel(): boolean {
    if (this.active === null) return false;
    this.active.cancelRequested = true;
    return true;
  }

  /** cleanup:current. The active run's progress per item, in execution order. */
  current(): CleanupCurrent | null {
    const run = this.active;
    if (run === null) return null;
    return { runId: run.runId, progress: [...run.progress.values()].map((p) => ({ ...p })) };
  }

  isRunning(): boolean {
    return this.active !== null;
  }

  // ---- run loop

  private async runAll(run: Run): Promise<CleanupRunResult> {
    try {
      run.tools = await Promise.resolve(this.deps.getToolPaths()).catch(() => ({
        gitPath: null,
        dockerPath: null,
      }));
      const { worktreeGroups, docker } = this.order(run.plan.items);
      for (const item of [...worktreeGroups.flat(), ...docker]) {
        this.setProgress(run, { runId: run.runId, itemId: item.itemId, state: 'queued' });
      }

      for (const group of worktreeGroups) {
        for (const item of group) await this.step(run, item, () => this.worktreeItem(run, item));
      }

      if (docker.length > 0) {
        let context: string | null = null;
        let why = 'not verified';
        const pinned = this.deps.getPinnedDaemon();
        const dockerPath = run.tools.dockerPath;
        if (!run.cancelRequested && pinned !== null && dockerPath !== null) {
          const check = await verifyDaemon(runRead, dockerPath, pinned);
          if (check.ok) context = check.context;
          else why = check.why;
        }
        if (context === null && !run.cancelRequested) {
          this.deps.logger?.warn('docker daemon re-verification failed', { why });
        }
        for (const item of docker) {
          await this.step(run, item, () =>
            context === null
              ? Promise.resolve(this.skip(run, item, 'skipped_changed', 'changed'))
              : this.dockerItem(run, item, context),
          );
        }
      }
      this.updateRegistryAndCache(run);
    } catch (err) {
      this.deps.logger?.warn('cleanup run failed', { error: errName(err) });
    }
    return {
      runId: run.runId,
      results: run.results,
      worktreeFreedBytes: clampBytes(run.worktreeFreed),
      dockerReclaimedBytes: clampBytes(run.dockerReclaimed),
    };
  }

  /** Worktrees grouped per repo (first appearance), then Docker in kind order. */
  private order(items: readonly PlanItem[]): {
    worktreeGroups: PlanItem[][];
    docker: PlanItem[];
  } {
    const groups = new Map<string, PlanItem[]>();
    const docker: PlanItem[] = [];
    for (const item of items) {
      if (item.kind === 'worktree') {
        const entry = this.deps.registry.getWorktree(item.itemId);
        const key = entry?.repoCommonDir || `?${item.itemId}`;
        const group = groups.get(key) ?? [];
        group.push(item);
        groups.set(key, group);
      } else {
        docker.push(item);
      }
    }
    const kindOf = (item: PlanItem): number =>
      DOCKER_ORDER.indexOf(item.kind.slice('docker_'.length) as DockerItemKind);
    docker.sort((a, b) => kindOf(a) - kindOf(b));
    return { worktreeGroups: [...groups.values()], docker };
  }

  private async step(run: Run, item: PlanItem, fn: () => Promise<ExecResult>): Promise<void> {
    let out: ExecResult;
    if (run.cancelRequested) {
      out = this.skip(run, item, 'skipped_cancelled', 'cancelled');
    } else {
      this.setProgress(run, { runId: run.runId, itemId: item.itemId, state: 'running' });
      try {
        out = await fn();
      } catch (err) {
        this.deps.logger?.warn('cleanup item threw', { error: errName(err) });
        out = result(item.itemId, 'failed', { reason: 'command_failed' });
      }
    }
    run.results.push(out);
    const progress: CleanupProgress = { runId: run.runId, itemId: item.itemId, state: out.status };
    if (out.measuredFreedBytes !== undefined) progress.measuredFreedBytes = out.measuredFreedBytes;
    this.setProgress(run, progress);
  }

  private setProgress(run: Run, progress: CleanupProgress): void {
    run.progress.set(progress.itemId, progress);
    this.safeEmit(() => this.deps.emitProgress(progress));
  }

  private safeEmit(fn: () => void): void {
    try {
      fn();
    } catch (err) {
      this.deps.logger?.warn('cleanup event listener threw', { error: errName(err) });
    }
  }

  // ---- audit

  private audit(run: Run, itemId: string, argv: unknown, resultText: string): void {
    this.deps.cache.appendAudit({
      ts: this.now(),
      planId: run.plan.planId,
      itemId,
      argvJson: JSON.stringify(argv).slice(0, AUDIT_ARGV_MAX),
      result: resultText.slice(0, AUDIT_RESULT_MAX),
    });
  }

  /** A skipped (or already gone) item: one audit row, zero exec calls. */
  private skip(run: Run, item: PlanItem, status: ExecStatus, reason?: ExecReason): ExecResult {
    try {
      this.audit(
        run,
        item.itemId,
        item.argv,
        reason === undefined ? status : `${status}:${reason}`,
      );
    } catch (err) {
      this.deps.logger?.warn('audit append failed', { error: errName(err) });
    }
    return result(item.itemId, status, reason === undefined ? {} : { reason });
  }

  /**
   * The single runMutating call site. Writes the `started` row first (no row, no command),
   * then the `final` row with the exit status. Never signals the child.
   */
  private async runCommand(
    run: Run,
    itemId: string,
    argv: readonly string[],
    opts: { binaryPath: string; pinnedContext?: string },
  ): Promise<CommandOutcome> {
    try {
      this.audit(run, itemId, argv, `started run=${run.runId}`);
    } catch (err) {
      this.deps.logger?.warn('audit append failed; command not run', { error: errName(err) });
      return { kind: 'error' };
    }
    let outcome: CommandOutcome;
    let final: string;
    try {
      const res = await runMutating(run.permit, argv, opts);
      outcome = { kind: 'ran', res };
      final = res.timedOut ? 'timeout' : `exit=${String(res.exitCode)}`;
    } catch (err) {
      outcome = { kind: 'error' };
      final = `error:${errName(err)}`;
    }
    try {
      this.audit(run, itemId, argv, final);
    } catch (err) {
      this.deps.logger?.warn('audit append failed', { error: errName(err) });
    }
    return outcome;
  }

  // ---- worktrees

  private async worktreeItem(run: Run, item: PlanItem): Promise<ExecResult> {
    const id = item.itemId;
    const action = resolveAction(run.action, 'worktree');
    const overridden = run.overrides.has(id);

    // Plan-level gates: no reads, no exec calls.
    if (action === null || !item.evaluation.removable) {
      return this.skip(run, item, 'skipped_blocked', blockedReason(item.evaluation));
    }
    if (item.evaluation.needsOverride && !overridden) {
      return this.skip(run, item, 'skipped_blocked', 'not_confirmed');
    }
    const entry = this.deps.registry.getWorktree(id);
    const gitPath = run.tools.gitPath;
    if (entry === undefined || entry.fingerprint !== item.fingerprint || gitPath === null) {
      return this.skip(run, item, 'skipped_changed', 'changed');
    }

    // Size before (read-only, lstat only), for the freed-bytes figure.
    let walkBytes: number | null = null;
    if (action !== 'clear_build_dirs' && !entry.item.flags.missing) {
      walkBytes = await this.measure(entry);
    }

    // Fresh state of the whole repo, then this worktree by realpath.
    const fresh = await this.freshWorktree(entry, gitPath);
    if (fresh.kind === 'gone')
      return this.goneWorktree(run, item, entry, action, fresh.repo, gitPath);
    if (fresh.kind === 'changed') return this.skip(run, item, 'skipped_changed', 'changed');
    const { repo, state, primary } = fresh;
    if (state.fingerprint !== item.fingerprint) {
      return this.skip(run, item, 'skipped_changed', 'changed');
    }

    const evaluation = evaluateSafety(
      entry.item,
      { ...toFreshStatus(state), primary: primary || state.flags.primary },
      action,
    );
    if (!evaluation.removable) {
      return this.skip(run, item, 'skipped_blocked', blockedReason(evaluation));
    }
    if (evaluation.needsOverride && !overridden) {
      return this.skip(run, item, 'skipped_blocked', 'not_confirmed');
    }

    // The argv from fresh facts must be exactly what the user confirmed.
    let argv: string[][];
    try {
      argv = this.worktreeArgv(action, repo.commonDir, state, evaluation, overridden);
    } catch (err) {
      if (!(err instanceof ArgvBuildError)) throw err;
      return this.skip(run, item, 'skipped_changed', 'changed');
    }
    if (!argvEqual(argv, item.argv)) return this.skip(run, item, 'skipped_changed', 'changed');

    if (action === 'clear_build_dirs') return this.clearBuildDirsItem(run, item, state, gitPath);

    const first = argv[0];
    if (first === undefined) return this.skip(run, item, 'skipped_changed', 'changed');
    if (first[3] === 'worktree' && first[4] === 'prune' && !this.pruneIsSafe(repo)) {
      return this.skip(run, item, 'skipped_blocked', 'unmounted');
    }
    return this.removeWorktree(run, item, state, argv, gitPath, walkBytes);
  }

  private worktreeArgv(
    action: CleanupAction,
    commonDir: string,
    state: WorktreeGitState,
    evaluation: SafetyEvaluation,
    overridden: boolean,
  ): string[][] {
    if (action === 'clear_build_dirs') return [];
    const force = executionForceCount(evaluation.reasons, overridden);
    const argv = [worktreeRemovalArgv(commonDir, state.realpath, evaluation.reasons, force)];
    if (
      action === 'remove_with_branch' &&
      state.branch !== null &&
      !state.flags.detached &&
      isDeletableBranchName(state.branch)
    ) {
      argv.push(gitBranchDeleteArgv(commonDir, state.branch));
    }
    return argv;
  }

  /**
   * `git worktree prune` drops the bookkeeping of every missing, unlocked worktree of the repo,
   * not just this one. It runs only when each of them is really gone (on a mounted volume): a
   * worktree on an unplugged drive also looks missing and must keep its entry.
   */
  private pruneIsSafe(repo: RepoWorktreeState): boolean {
    return repo.worktrees.every(
      (w) => w.flags.locked || !(w.flags.missing || w.flags.prunable) || w.volumeMounted,
    );
  }

  private async freshWorktree(
    entry: RegisteredWorktree,
    gitPath: string,
  ): Promise<
    /** `repo` is the fresh repo read when it succeeded (null when the repo itself is gone). */
    | { kind: 'gone'; repo: RepoWorktreeState | null }
    | { kind: 'changed' }
    | { kind: 'ok'; repo: RepoWorktreeState; state: WorktreeGitState; primary: boolean }
  > {
    const repoDir = entry.repoCommonDir !== '' ? entry.repoCommonDir : entry.realpath;
    let repo: RepoWorktreeState;
    try {
      const read = this.deps.readRepo ?? readRepoWorktrees;
      repo = await read(repoDir, {
        gitPath,
        staleDays: this.deps.getSettings().staleDays,
        now: this.now(),
        ...(this.deps.volumesRoot === undefined ? {} : { volumesRoot: this.deps.volumesRoot }),
      });
    } catch (err) {
      if (!(err instanceof RepoReadError)) {
        this.deps.logger?.warn('worktree re-read threw', { error: errName(err) });
      }
      return (await pathIsGone(entry.realpath)) && (await pathIsGone(repoDir))
        ? { kind: 'gone', repo: null }
        : { kind: 'changed' };
    }
    if (entry.repoCommonDir !== '' && repo.commonDir !== entry.repoCommonDir) {
      return { kind: 'changed' };
    }
    const state = repo.worktrees.find((w) => w.realpath === entry.realpath);
    if (state === undefined) {
      // No longer a worktree of this repo: gone if nothing is at the path, else moved/changed.
      return (await pathIsGone(entry.realpath)) ? { kind: 'gone', repo } : { kind: 'changed' };
    }
    const unreadable = !state.flags.missing && !state.flags.prunable;
    if (state.readFailed && unreadable) return { kind: 'changed' };

    let primary = state.flags.primary;
    if (!state.flags.missing) {
      const dirs = await this.gitDirs(gitPath, state.path);
      if (dirs === null || dirs.commonDir !== repo.commonDir) return { kind: 'changed' };
      primary = primary || dirs.gitDir === dirs.commonDir;
    }
    return { kind: 'ok', repo, state, primary };
  }

  /**
   * The worktree no longer exists: an earlier item of this run pruned it (`worktree prune`
   * drops every missing entry of the repo, not just its own) or it was removed outside the app.
   * When the confirmed argv also deletes its branch, that command still runs, but only when
   *   - the branch delete rebuilt from the fresh repo read deep-equals the confirmed one,
   *   - no worktree of the repo has the branch checked out, and
   *   - a fresh ref read shows the branch at exactly the confirmed HEAD.
   * The branch already gone: already_gone. Any check failing, or `branch -d` refusing: partial
   * (the worktree is gone, the branch is kept). Nothing else runs; there is no prune here.
   */
  private async goneWorktree(
    run: Run,
    item: PlanItem,
    entry: RegisteredWorktree,
    action: CleanupAction,
    repo: RepoWorktreeState | null,
    gitPath: string,
  ): Promise<ExecResult> {
    const id = item.itemId;
    const planned = item.argv[1];
    if (
      action !== 'remove_with_branch' ||
      repo === null ||
      item.argv.length !== 2 ||
      planned === undefined
    ) {
      return this.skip(run, item, 'already_gone');
    }
    const kept = (): ExecResult => this.skip(run, item, 'partial', 'changed');

    const branch = entry.item.branch;
    let argv: string[];
    try {
      if (branch === null || entry.item.flags.detached || !isDeletableBranchName(branch)) {
        return kept();
      }
      argv = gitBranchDeleteArgv(repo.commonDir, branch);
    } catch (err) {
      if (!(err instanceof ArgvBuildError)) throw err;
      return kept();
    }
    if (!argvEqual([argv], [planned])) return kept();
    if (repo.worktrees.some((w) => w.branch === branch)) return kept();

    const tip = await this.branchTip(gitPath, repo.commonDir, branch);
    if (tip === 'absent') return this.skip(run, item, 'already_gone');
    if (tip === null || tip !== entry.item.headSha) return kept();

    const deleted = await this.runCommand(run, id, argv, { binaryPath: gitPath });
    if (deleted.kind === 'error') return result(id, 'partial', { reason: 'command_failed' });
    if (deleted.res.timedOut || deleted.res.exitCode !== 0) {
      return result(id, 'partial', { reason: 'command_failed', stderr: deleted.res.stderr });
    }
    return result(id, 'removed');
  }

  /** The sha `refs/heads/<branch>` points at; 'absent' when there is no such branch. */
  private async branchTip(
    gitPath: string,
    commonDir: string,
    branch: string,
  ): Promise<string | 'absent' | null> {
    try {
      const res = await runRead(
        'git',
        ['-C', commonDir, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`],
        { binaryPath: gitPath },
      );
      if (res.timedOut) return null;
      const out = res.stdout.trim();
      if (res.exitCode === 1 && out === '') return 'absent';
      return res.exitCode === 0 && /^[0-9a-f]{40,64}$/.test(out) ? out : null;
    } catch {
      return null;
    }
  }

  /** `rev-parse --git-dir --git-common-dir`: equal for the primary checkout only. */
  private async gitDirs(
    gitPath: string,
    worktree: string,
  ): Promise<{ gitDir: string; commonDir: string } | null> {
    try {
      const res = await runRead(
        'git',
        ['-C', worktree, 'rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir'],
        { binaryPath: gitPath },
      );
      if (res.timedOut || res.exitCode !== 0) return null;
      const lines = res.stdout.split('\n').filter((l) => l !== '');
      if (lines.length !== 2 || !lines.every((l) => path.isAbsolute(l))) return null;
      return { gitDir: lines[0] as string, commonDir: lines[1] as string };
    } catch {
      return null;
    }
  }

  private async measure(entry: RegisteredWorktree): Promise<number | null> {
    try {
      const others = this.deps.registry
        .list()
        .filter((e): e is RegisteredWorktree => e.kind === 'worktree' && e !== entry)
        .map((e) => e.realpath)
        .filter((p) => p.startsWith(`${entry.realpath}/`));
      const walked = await sizeWalk(entry.realpath, {
        excludeRoots: others,
        progressIntervalMs: 0,
      });
      return walked.partial ? null : walked.totalBytes;
    } catch {
      return null;
    }
  }

  private async removeWorktree(
    run: Run,
    item: PlanItem,
    state: WorktreeGitState,
    argv: readonly string[][],
    gitPath: string,
    walkBytes: number | null,
  ): Promise<ExecResult> {
    const id = item.itemId;
    const [removal, branchDelete] = argv as [string[], string[] | undefined];
    const isPrune = removal[3] === 'worktree' && removal[4] === 'prune';
    const before = isPrune ? null : await freeBytes(state.realpath);

    const removed = await this.runCommand(run, id, removal, { binaryPath: gitPath });
    if (removed.kind === 'error') return result(id, 'failed', { reason: 'command_failed' });
    const res = removed.res;
    if (res.timedOut || res.exitCode !== 0) {
      if (!isPrune && /is not a working tree/i.test(res.stderr)) {
        return result(id, 'already_gone', { stderr: res.stderr });
      }
      return result(id, 'failed', { reason: 'command_failed', stderr: res.stderr });
    }

    let freed: number | undefined;
    if (!isPrune) {
      const after = await freeBytes(state.realpath);
      const delta = before !== null && after !== null ? clampBytes(after - before) : null;
      // statfs is the measurement; the walk caps it (other processes free space too).
      freed =
        delta !== null
          ? walkBytes !== null
            ? Math.min(delta, walkBytes)
            : delta
          : (walkBytes ?? undefined);
      if (freed !== undefined) run.worktreeFreed += clampBytes(freed);
    }

    if (branchDelete !== undefined) {
      const deleted = await this.runCommand(run, id, branchDelete, { binaryPath: gitPath });
      if (deleted.kind === 'error') {
        return result(id, 'partial', {
          reason: 'command_failed',
          ...(freed === undefined ? {} : { freed }),
        });
      }
      if (deleted.res.timedOut || deleted.res.exitCode !== 0) {
        // `branch -d` refuses a squash-merged branch git cannot prove merged: partial.
        return result(id, 'partial', {
          reason: 'command_failed',
          stderr: deleted.res.stderr,
          ...(freed === undefined ? {} : { freed }),
        });
      }
    }
    return result(id, 'removed', freed === undefined ? {} : { freed });
  }

  private async clearBuildDirsItem(
    run: Run,
    item: PlanItem,
    state: WorktreeGitState,
    gitPath: string,
  ): Promise<ExecResult> {
    const id = item.itemId;
    const deletePaths = item.deletePaths ?? [];
    if (deletePaths.length === 0) return this.skip(run, item, 'already_gone');
    const auditArgv = ['clear_build_dirs', state.realpath, ...deletePaths];
    try {
      this.audit(run, id, auditArgv, `started run=${run.runId}`);
    } catch (err) {
      this.deps.logger?.warn('audit append failed; build dirs not cleared', {
        error: errName(err),
      });
      return result(id, 'failed', { reason: 'command_failed' });
    }

    let res: ClearBuildDirsResult | null = null;
    try {
      res = await clearBuildDirs(run.permit, state.realpath, deletePaths, {
        runRead: (argv) => runRead('git', argv, { binaryPath: gitPath }),
        ...(this.deps.homeDir === undefined ? {} : { homeDir: this.deps.homeDir }),
      });
    } catch (err) {
      this.deps.logger?.warn('clearBuildDirs threw', { error: errName(err) });
    }
    if (res !== null && res.refused === undefined) {
      const cleared = res.results
        .filter((r) => r.status === 'removed' || r.status === 'already_gone')
        .map((r) => r.relPath ?? path.relative(state.realpath, r.path));
      if (cleared.length > 0) run.clearedBuildDirs.set(id, cleared);
    }
    const out = this.classifyBuildDirs(id, res);
    try {
      this.audit(run, id, auditArgv, `${out.status}${out.reason ? `:${out.reason}` : ''}`);
    } catch (err) {
      this.deps.logger?.warn('audit append failed', { error: errName(err) });
    }
    if (out.measuredFreedBytes !== undefined) run.worktreeFreed += out.measuredFreedBytes;
    return out;
  }

  private classifyBuildDirs(id: string, res: ClearBuildDirsResult | null): ExecResult {
    if (res === null) return result(id, 'failed', { reason: 'command_failed' });
    if (res.refused !== undefined) {
      return result(id, 'skipped_blocked', {
        reason: res.refused === 'primary' ? 'primary' : 'blocked',
      });
    }
    const freed = res.measuredFreedBytes === undefined ? {} : { freed: res.measuredFreedBytes };
    const count = (s: string) => res.results.filter((r) => r.status === s).length;
    const removed = count('removed');
    const failed = count('failed');
    const changed = count('skipped_changed');
    const skipped = res.results.length - removed - failed - count('already_gone');
    if (failed === 0 && skipped === 0) {
      return result(id, removed > 0 ? 'removed' : 'already_gone', freed);
    }
    if (removed > 0) return result(id, 'partial', { reason: 'command_failed', ...freed });
    if (failed > 0) return result(id, 'failed', { reason: 'command_failed' });
    return changed > 0
      ? result(id, 'skipped_changed', { reason: 'changed' })
      : result(id, 'skipped_blocked', { reason: 'blocked' });
  }

  // ---- Docker

  private async dockerItem(run: Run, item: PlanItem, context: string): Promise<ExecResult> {
    const id = item.itemId;
    if (!item.evaluation.removable) {
      return this.skip(run, item, 'skipped_blocked', blockedReason(item.evaluation));
    }
    if (item.evaluation.needsTypedConfirm && !this.typedConfirmed(run, item)) {
      return this.skip(run, item, 'skipped_blocked', 'not_confirmed');
    }
    if (item.evaluation.needsOverride && !run.overrides.has(id)) {
      return this.skip(run, item, 'skipped_blocked', 'not_confirmed');
    }
    const entry = this.deps.registry.getDocker(id);
    const dockerPath = run.tools.dockerPath;
    if (
      entry === undefined ||
      entry.fingerprint !== item.fingerprint ||
      item.kind !== `docker_${entry.dockerKind}` ||
      dockerPath === null
    ) {
      return this.skip(run, item, 'skipped_changed', 'changed');
    }

    const fresh = await resolveDockerItem(runRead, dockerPath, context, {
      dockerKind: entry.dockerKind,
      dockerId: entry.dockerId,
      createdAt: entry.item.createdAt,
    });
    if (fresh.state === 'gone') return this.skip(run, item, 'already_gone');
    if (fresh.state === 'changed') return this.skip(run, item, 'skipped_changed', 'changed');

    const evaluation = evaluateSafety(entry.item, {
      kind: 'docker',
      dockerKind: entry.dockerKind,
      inUse: fresh.inUse,
      databaseSignal: hasDatabaseSignal(entry.item),
      daemonOk: true,
    });
    if (!evaluation.removable) {
      return this.skip(run, item, 'skipped_blocked', blockedReason(evaluation));
    }
    if (evaluation.needsTypedConfirm && !this.typedConfirmed(run, item)) {
      return this.skip(run, item, 'skipped_blocked', 'not_confirmed');
    }
    // Symmetric with the typed check: a fresh verdict needing an override needs a token-bound one.
    if (evaluation.needsOverride && !run.overrides.has(id)) {
      return this.skip(run, item, 'skipped_blocked', 'not_confirmed');
    }

    let argv: string[][];
    try {
      argv = [dockerRemovalArgv(context, entry.dockerKind, entry.dockerId)];
    } catch (err) {
      if (!(err instanceof ArgvBuildError)) throw err;
      return this.skip(run, item, 'skipped_changed', 'changed');
    }
    if (!argvEqual(argv, item.argv)) return this.skip(run, item, 'skipped_changed', 'changed');

    return this.removeDocker(run, item, entry, argv[0] as string[], dockerPath, context);
  }

  private typedConfirmed(run: Run, item: PlanItem): boolean {
    const typed = run.grant.typedConfirms[item.itemId];
    return (
      item.expectedTypedName !== undefined &&
      typeof typed === 'string' &&
      typed === item.expectedTypedName
    );
  }

  private async removeDocker(
    run: Run,
    item: PlanItem,
    entry: RegisteredDocker,
    argv: string[],
    dockerPath: string,
    context: string,
  ): Promise<ExecResult> {
    const id = item.itemId;
    const outcome = await this.runCommand(run, id, argv, {
      binaryPath: dockerPath,
      pinnedContext: context,
    });
    if (outcome.kind === 'error') return result(id, 'failed', { reason: 'command_failed' });
    const res = outcome.res;
    if (res.timedOut || res.exitCode !== 0) {
      if (/no such (container|image|volume)/i.test(res.stderr)) {
        return result(id, 'already_gone', { stderr: res.stderr });
      }
      return result(id, 'failed', { reason: 'command_failed', stderr: res.stderr });
    }
    // Docker reclaims inside its VM; the figure is Docker's, not a host measurement.
    const reclaimed =
      entry.dockerKind === 'action'
        ? (parseReclaimedSpace(res.stdout) ?? item.reclaimableBytes ?? 0)
        : (item.sizeBytes ?? 0);
    run.dockerReclaimed += clampBytes(reclaimed);
    return result(id, 'removed');
  }

  // ---- after the run

  /**
   * Removed items leave the registry and the current scan result (re-emitted as scan:result);
   * cleared worktrees get their new sizes there; every touched item's cache row is invalidated.
   * A worktree reported partial is gone too (only its branch was kept).
   */
  private updateRegistryAndCache(run: Run): void {
    const gone = new Set<string>();
    const updated = new Map<string, WorktreeItem>();
    const worktreeRows: string[] = [];
    const dockerRows: { kind: string; id: string }[] = [];
    for (const r of run.results) {
      const touched =
        r.status === 'removed' || r.status === 'already_gone' || r.status === 'partial';
      if (!touched) continue;
      const entry = this.deps.registry.get(r.itemId);
      if (entry === undefined) continue;
      if (entry.kind === 'worktree') {
        worktreeRows.push(entry.itemId);
        if (run.action !== 'clear_build_dirs') {
          gone.add(entry.itemId);
        } else {
          const cleared = run.clearedBuildDirs.get(entry.itemId) ?? [];
          const next = withBuildDirsCleared(entry.item, cleared);
          if (next !== entry.item) updated.set(entry.itemId, next);
        }
      } else {
        dockerRows.push({ kind: entry.dockerKind, id: entry.dockerId });
        if (entry.dockerKind !== 'action') gone.add(entry.itemId);
      }
    }
    try {
      if (worktreeRows.length > 0) this.deps.cache.invalidateWorktreeScans(worktreeRows);
      if (dockerRows.length > 0) this.deps.cache.invalidateDockerItems(dockerRows);
    } catch (err) {
      this.deps.logger?.warn('cache invalidation failed', { error: errName(err) });
    }
    if (gone.size === 0 && updated.size === 0) return;
    this.deps.registry.replace(
      this.deps.registry.list().flatMap((e): RegisteredItem[] => {
        if (gone.has(e.itemId)) return [];
        const item = e.kind === 'worktree' ? updated.get(e.itemId) : undefined;
        return item === undefined ? [e] : [{ ...(e as RegisteredWorktree), item }];
      }),
    );
    try {
      this.deps.applyToScan({ removedItemIds: [...gone], updatedWorktrees: [...updated.values()] });
    } catch (err) {
      this.deps.logger?.warn('scan result update failed', { error: errName(err) });
    }
  }
}
