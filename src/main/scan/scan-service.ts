// The main-process scan service (spec 3.4, 4, 5.1).
//
// Owns the scan lifecycle: it loads the fresh cache at startup, answers scan:start from the cache
// or by asking the scanner utility process, merges the scanner's output with the cache, attaches
// the safety evaluation to every item, writes cache rows, runs orphan GC after a complete scan,
// and feeds the registry that plans and details resolve ItemIds against.
//
// The scanner is reached through a small port (ScannerClient), which UtilityHost satisfies, so the
// service is testable with a fake scanner. Progress and partial results are throttled to 10 per
// second; the final result is never throttled and is always delivered. Whatever happens (complete,
// cancelled, failed, scanner timeout or crash) the OperationLock is released before the last event.
import { z } from 'zod';
import { evaluateSafety } from '@lib/safety/evaluate-safety';
import {
  DockerInfoSchema,
  parseItemId,
  type AppError,
  type DockerInfo,
  type DockerItem,
  type FreshStatus,
  type ScanProgress,
  type ScanRequest,
  type ScanResult,
  type ScannerEvent,
  type ScannerRequest,
  type ScannerResponse,
  type ScanSkipEntry,
  type Settings,
  type WorktreeItem,
} from '@shared/contracts';
import { worktreeFingerprint } from '@node/git/read-worktree-state';
import { RpcError, type RequestOptions } from '@node/rpc/port-rpc';
import { isFresh } from '../cache/freshness';
import type { CacheStore } from '../cache/cache-store';
import { IpcError } from '../ipc/gateway';
import type { OperationLock } from '../operation-lock';
import {
  decodeDockerRow,
  decodeWorktreeRow,
  encodeDockerRow,
  encodeWorktreeRow,
  hasDatabaseSignal,
  type CachedDocker,
  type CachedWorktree,
  type DockerBase,
  type WorktreeBase,
} from './scan-cache-rows';
import { dockerFingerprint, type RegisteredItem, type ScanRegistry } from './scan-registry';

/** Spacing that keeps a stream at or below 10 events per second (9.09/s). */
export const THROTTLE_INTERVAL_MS = 110;
export const SCAN_META_KEY = 'scan.meta';

/** The part of UtilityHost the scan service uses; tests pass a fake. */
export interface ScannerClient {
  request(payload: ScannerRequest, options?: RequestOptions): Promise<ScannerResponse>;
  onEvent(listener: (event: ScannerEvent) => void): () => void;
}

export interface ToolPaths {
  gitPath: string | null;
  dockerPath: string | null;
}

export interface ScanServiceLogger {
  warn(message: string, meta?: Record<string, unknown>): void;
}

export interface ScanServiceOptions {
  cache: CacheStore;
  lock: OperationLock;
  scanner: ScannerClient;
  registry: ScanRegistry;
  getSettings: () => Settings;
  getToolPaths: () => ToolPaths | Promise<ToolPaths>;
  emitProgress: (progress: ScanProgress) => void;
  emitResult: (result: ScanResult) => void;
  /**
   * Resolves a worktree's git common dir for the registry and cache row. Optional: without it the
   * value is kept from an earlier cache row, or empty.
   */
  resolveRepoCommonDir?: (realpath: string) => Promise<string | null>;
  now?: () => number;
  logger?: ScanServiceLogger;
}

export type ScanStartStatus = 'started' | 'cached' | 'already_running';

/** What a cleanup run changed, for the current scan result. */
export interface CleanupScanUpdate {
  /** Items that no longer exist (removed, already gone, or a worktree whose branch was kept). */
  removedItemIds: readonly string[];
  /** Worktrees whose build dirs were cleared: their new sizes, breakdown and buildDirs. */
  updatedWorktrees: readonly WorktreeItem[];
}

export interface ScanCurrent {
  running: boolean;
  progress: ScanProgress | null;
  result: ScanResult | null;
}

export interface ScanService {
  /** BUSY (IpcError) while a cleanup holds the OperationLock. */
  start(args: { force: boolean }): { status: ScanStartStatus };
  /** True when a running scan was asked to stop. */
  cancel(): boolean;
  current(): ScanCurrent;
  isScanning(): boolean;
  /** Fires once per completed scan (not for a cancelled or failed one). */
  onScanCompleted(listener: (result: ScanResult) => void): () => void;
  /**
   * After a cleanup: drops removed items from, and replaces cleared worktrees in, the current
   * result, then emits it as a final scan:result with the same scannedAt (so the renderer
   * reconciles without treating it as a new scan). Not a scan: plans are not made stale and
   * no completion listener fires. No-op without a current result.
   */
  applyCleanupResult(update: CleanupScanUpdate): void;
}

const ScanMetaSchema = z.strictObject({
  completedAt: z.number().int().nonnegative(),
  docker: DockerInfoSchema,
  deniedPaths: z.array(z.string().max(4096)),
});
type ScanMeta = z.infer<typeof ScanMetaSchema>;

const NO_DOCKER: DockerInfo = {
  state: 'not_installed',
  contextName: null,
  daemonId: null,
  vmDiskBytes: null,
};

const MAX_SKIP = 5000;
const RESOLVE_BATCH = 8;

// ---------------------------------------------------------------------------------------
// Safety attachment

function stripSafety<T extends { safety: unknown }>(item: T): Omit<T, 'safety'> {
  const { safety, ...rest } = item;
  void safety;
  return rest;
}

function worktreeFresh(base: WorktreeBase, volumeMounted: boolean): FreshStatus {
  return {
    kind: 'worktree',
    ...base.flags,
    operationInProgress: base.operationInProgress !== null,
    volumeMounted,
  };
}

function dockerFresh(base: DockerBase, databaseSignal: boolean, daemonOk: boolean): FreshStatus {
  return {
    kind: 'docker',
    dockerKind: base.dockerKind,
    inUse: base.inUse,
    databaseSignal,
    daemonOk,
  };
}

function realpathOf(item: Pick<WorktreeItem, 'itemId' | 'path'>): string {
  const parsed = parseItemId(item.itemId);
  return parsed?.kind === 'worktree' ? parsed.path : item.path;
}

interface PreparedWorktree {
  item: WorktreeItem;
  realpath: string;
  fingerprint: string;
  volumeMounted: boolean;
  /** Size and breakdown came from an unchanged fresh cache row, which is left as it is. */
  reused: boolean;
}

function prepareWorktree(
  scanned: WorktreeItem,
  cached: CachedWorktree | undefined,
): PreparedWorktree {
  const realpath = realpathOf(scanned);
  const fingerprint = worktreeFingerprint(
    realpath,
    scanned.headSha,
    scanned.flags,
    scanned.dirtyFileCount,
    scanned.operationInProgress,
  );
  let base: WorktreeBase = stripSafety(scanned);
  const volumeMounted = !scanned.safety.reasons.includes('volume_unmounted');

  const unchanged = cached !== undefined && cached.fingerprint === fingerprint;
  let reused = false;
  if (unchanged && cached.base.sizeBytes !== null) {
    reused = true;
    if (base.sizeBytes === null) {
      base = {
        ...base,
        sizeBytes: cached.base.sizeBytes,
        breakdown: cached.base.breakdown,
        buildDirs: cached.base.buildDirs,
      };
    }
  }
  const item: WorktreeItem = {
    ...base,
    safety: evaluateSafety(base, worktreeFresh(base, volumeMounted)),
  };
  return { item, realpath, fingerprint, volumeMounted, reused };
}

function prepareDocker(scanned: DockerItem, daemonOk: boolean): DockerItem {
  const base: DockerBase = stripSafety(scanned);
  return {
    ...base,
    safety: evaluateSafety(base, dockerFresh(base, hasDatabaseSignal(scanned), daemonOk)),
  };
}

/** Same attachment for a result that is not yet in the registry (partials, errors). */
function prepareResult(
  result: ScanResult,
  reuse: ReadonlyMap<string, CachedWorktree>,
): { result: ScanResult; worktrees: PreparedWorktree[] } {
  const daemonOk = result.docker.state === 'ok';
  const worktrees = result.worktrees.map((w) => prepareWorktree(w, reuse.get(w.itemId)));
  return {
    worktrees,
    result: {
      ...result,
      worktrees: worktrees.map((p) => p.item),
      dockerItems: result.dockerItems.map((d) => prepareDocker(d, daemonOk)),
    },
  };
}

// ---------------------------------------------------------------------------------------
// Throttle

/** Leading + trailing throttle: at most one emit per `intervalMs`, always ending on the newest value. */
class Throttle<T> {
  private last = -Infinity;
  private pending: { value: T } | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly emit: (value: T) => void,
    private readonly intervalMs: number,
    private readonly now: () => number,
  ) {}

  push(value: T): void {
    const wait = this.last + this.intervalMs - this.now();
    if (wait <= 0 && this.timer === null) {
      this.last = this.now();
      this.pending = null;
      this.emit(value);
      return;
    }
    this.pending = { value };
    if (this.timer !== null) return;
    this.timer = setTimeout(
      () => {
        this.timer = null;
        const pending = this.pending;
        this.pending = null;
        if (pending === null) return;
        this.last = this.now();
        this.emit(pending.value);
      },
      Math.max(wait, 0),
    );
  }

  /** Drops anything still waiting. */
  cancel(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    this.pending = null;
  }
}

// ---------------------------------------------------------------------------------------

interface Run {
  requestId: string;
  controller: AbortController;
  cancelled: boolean;
  lastProgress: ScanProgress | null;
  /** The newest raw partial from the scanner. */
  rawPartial: ScanResult | null;
  /** The newest partial that went out to the renderer (processed). */
  partial: ScanResult | null;
  failedEmitted: boolean;
}

function toAppError(err: unknown): AppError {
  if (err instanceof RpcError) return err.toAppError();
  if ((err as { name?: unknown } | null)?.name === 'AbortError') {
    return { code: 'CANCELLED', message: 'scan cancelled' };
  }
  return { code: 'INTERNAL', message: 'The scan failed unexpectedly' };
}

export function createScanService(options: ScanServiceOptions): ScanService {
  return new ScanServiceImpl(options);
}

class ScanServiceImpl implements ScanService {
  private readonly cache: CacheStore;
  private readonly lock: OperationLock;
  private readonly scanner: ScannerClient;
  private readonly registry: ScanRegistry;
  private readonly now: () => number;
  private readonly listeners = new Set<(result: ScanResult) => void>();
  private run: Run | null = null;
  /** The last good (final, error-free) result: what scan:current reports when idle. */
  private latest: ScanResult | null = null;
  private seq = 0;

  constructor(private readonly opts: ScanServiceOptions) {
    this.cache = opts.cache;
    this.lock = opts.lock;
    this.scanner = opts.scanner;
    this.registry = opts.registry;
    this.now = opts.now ?? Date.now;
    this.loadCache();
  }

  // ---- public

  start(args: { force: boolean }): { status: ScanStartStatus } {
    if (this.run !== null) return { status: 'already_running' };
    if (this.lock.heldBy() === 'cleanup') {
      throw new IpcError('BUSY', 'A cleanup is running. Try again when it finishes.', true);
    }
    if (!args.force && this.cacheIsFresh()) return { status: 'cached' };

    const release = this.lock.tryAcquire('scan');
    if (release === null) {
      throw new IpcError('BUSY', 'Another operation is running. Try again when it finishes.', true);
    }
    const run: Run = {
      requestId: `scan-${this.now()}-${++this.seq}`,
      controller: new AbortController(),
      cancelled: false,
      lastProgress: null,
      rawPartial: null,
      partial: null,
      failedEmitted: false,
    };
    this.run = run;
    void this.execute(run, args.force, release);
    return { status: 'started' };
  }

  cancel(): boolean {
    const run = this.run;
    if (run === null || run.cancelled) return false;
    run.cancelled = true;
    run.controller.abort();
    return true;
  }

  current(): ScanCurrent {
    const run = this.run;
    if (run === null) return { running: false, progress: null, result: this.latest };
    return { running: true, progress: run.lastProgress, result: run.partial ?? this.latest };
  }

  isScanning(): boolean {
    return this.run !== null;
  }

  onScanCompleted(listener: (result: ScanResult) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  applyCleanupResult(update: CleanupScanUpdate): void {
    const latest = this.latest;
    if (latest === null) return;
    const removed = new Set(update.removedItemIds);
    const updated = new Map(update.updatedWorktrees.map((w) => [w.itemId, w]));
    if (removed.size === 0 && updated.size === 0) return;
    const next: ScanResult = {
      ...latest,
      final: true,
      worktrees: latest.worktrees
        .filter((w) => !removed.has(w.itemId))
        .map((w) => updated.get(w.itemId) ?? w),
      dockerItems: latest.dockerItems.filter((d) => !removed.has(d.itemId)),
    };
    this.latest = next;
    // A cleanup holds the OperationLock, so no scan runs; if one somehow did, its own final
    // result replaces this one and must not be interleaved with it.
    if (this.run === null) this.emitResult(next);
  }

  // ---- cache

  private readMeta(): ScanMeta | null {
    const raw = this.cache.getSetting(SCAN_META_KEY);
    if (raw === undefined) return null;
    try {
      const parsed = ScanMetaSchema.safeParse(JSON.parse(raw));
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  private readWorktreeRows(): Map<string, CachedWorktree> {
    const rows = new Map<string, CachedWorktree>();
    for (const row of this.cache.listWorktreeScans()) {
      const decoded = decodeWorktreeRow(row);
      if (decoded !== null) rows.set(decoded.itemId, decoded);
    }
    return rows;
  }

  private readDockerRows(): CachedDocker[] {
    const rows: CachedDocker[] = [];
    for (const row of this.cache.listDockerItems()) {
      const decoded = decodeDockerRow(row);
      if (decoded !== null) rows.push(decoded);
    }
    return rows;
  }

  /** On startup: the fresh cache becomes the registry and the result scan:current reports. */
  private loadCache(): void {
    if (this.cache.needsRescan) return;
    try {
      const worktreeRows = [...this.readWorktreeRows().values()];
      const dockerRows = this.readDockerRows();
      const meta = this.readMeta();
      const metaFresh = meta !== null && isFresh(meta.completedAt, this.now());
      if (worktreeRows.length === 0 && dockerRows.length === 0 && !metaFresh) return;

      const docker =
        meta?.docker ??
        (dockerRows.length > 0 ? { ...NO_DOCKER, state: 'ok' as const } : NO_DOCKER);
      const daemonOk = docker.state === 'ok';
      const worktrees: WorktreeItem[] = [];
      const entries: RegisteredItem[] = [];
      for (const row of worktreeRows) {
        const item: WorktreeItem = {
          ...row.base,
          safety: evaluateSafety(row.base, worktreeFresh(row.base, row.volumeMounted)),
        };
        worktrees.push(item);
        entries.push({
          kind: 'worktree',
          itemId: item.itemId,
          realpath: realpathOf(item),
          repoCommonDir: row.repoCommonDir,
          fingerprint: row.fingerprint,
          item,
        });
      }
      const dockerItems: DockerItem[] = [];
      for (const row of dockerRows) {
        const item: DockerItem = {
          ...row.base,
          safety: evaluateSafety(row.base, dockerFresh(row.base, row.databaseSignal, daemonOk)),
        };
        dockerItems.push(item);
        entries.push({
          kind: 'docker',
          itemId: item.itemId,
          dockerKind: item.dockerKind,
          dockerId: item.dockerId,
          fingerprint: dockerFingerprint(item),
          item,
        });
      }
      const scannedAt =
        meta?.completedAt ??
        Math.min(...worktreeRows.map((r) => r.scannedAt), ...dockerRows.map((r) => r.scannedAt));
      this.registry.replace(entries);
      this.latest = {
        final: true,
        scannedAt,
        worktrees,
        dockerItems,
        docker,
        deniedPaths: meta?.deniedPaths ?? [],
      };
    } catch (err) {
      this.opts.logger?.warn('could not load the scan cache', { error: errName(err) });
    }
  }

  private cacheIsFresh(): boolean {
    if (this.cache.needsRescan || this.latest === null) return false;
    if (this.cache.listWorktreeScans().length > 0 || this.cache.listDockerItems().length > 0) {
      return true;
    }
    const meta = this.readMeta();
    return meta !== null && isFresh(meta.completedAt, this.now());
  }

  // ---- the run

  private emitProgress(progress: ScanProgress): void {
    try {
      this.opts.emitProgress(progress);
    } catch (err) {
      this.opts.logger?.warn('progress listener threw', { error: errName(err) });
    }
  }

  private emitResult(result: ScanResult): void {
    try {
      this.opts.emitResult(result);
    } catch (err) {
      this.opts.logger?.warn('result listener threw', { error: errName(err) });
    }
  }

  private async execute(run: Run, force: boolean, release: () => void): Promise<void> {
    let reuse: ReadonlyMap<string, CachedWorktree> = new Map();

    const progressThrottle = new Throttle<ScanProgress>(
      (p) => this.emitProgress(p),
      THROTTLE_INTERVAL_MS,
      this.now,
    );
    const partialThrottle = new Throttle<ScanResult>(
      (raw) => {
        const prepared = prepareResult(raw, reuse).result;
        run.partial = prepared;
        this.emitResult(prepared);
      },
      THROTTLE_INTERVAL_MS,
      this.now,
    );
    const unsubscribe = this.scanner.onEvent((event) => {
      if (event.type === 'progress' && event.requestId === run.requestId) {
        run.lastProgress = event.progress;
        if (event.progress.phase === 'failed') {
          progressThrottle.cancel();
          run.failedEmitted = true;
          this.emitProgress(event.progress);
        } else {
          progressThrottle.push(event.progress);
        }
      } else if (event.type === 'partial' && event.requestId === run.requestId) {
        run.rawPartial = event.result;
        partialThrottle.push(event.result);
      }
    });

    /** Ends the run: stops the streams and frees the lock, in that order, before the last event. */
    const settle = (): void => {
      progressThrottle.cancel();
      partialThrottle.cancel();
      unsubscribe();
      this.run = null;
      release();
    };

    try {
      const known = this.readWorktreeRows();
      reuse = force ? new Map() : known;
      const tools = await this.opts.getToolPaths();
      const settings = this.opts.getSettings();
      const request: ScanRequest = {
        type: 'scan',
        requestId: run.requestId,
        devRoots: settings.devRoots,
        addedPaths: settings.addedPaths,
        staleDays: settings.staleDays,
        gitPath: tools.gitPath,
        dockerPath: tools.dockerPath,
        skip: buildSkipList(reuse),
      };
      const response = await this.scanner.request(request, { signal: run.controller.signal });

      if (run.cancelled) {
        settle();
        this.finishCancelled(run, reuse);
        return;
      }
      if (response.type === 'error') {
        settle();
        this.finishFailed(run, response.error, reuse);
        return;
      }
      if (response.type !== 'result') {
        settle();
        this.finishFailed(run, { code: 'INTERNAL', message: 'Unexpected scanner reply' }, reuse);
        return;
      }
      await this.finishResult(run, response.result, known, reuse, settle);
    } catch (err) {
      settle();
      if (run.cancelled) {
        this.finishCancelled(run, reuse);
        return;
      }
      this.finishFailed(run, toAppError(err), reuse);
    }
  }

  private finishCancelled(run: Run, reuse: ReadonlyMap<string, CachedWorktree>): void {
    // The previous complete result stays what the renderer shows; with none, send what was gathered.
    const base =
      this.latest ??
      (run.rawPartial === null
        ? emptyResult(this.now())
        : prepareResult(run.rawPartial, reuse).result);
    this.emitResult({ ...base, final: false });
  }

  private finishFailed(
    run: Run,
    error: AppError,
    reuse: ReadonlyMap<string, CachedWorktree>,
  ): void {
    if (!run.failedEmitted) {
      const last = run.lastProgress;
      this.emitProgress({
        phase: 'failed',
        error: error.code,
        repos: last?.repos ?? 0,
        worktrees: last?.worktrees ?? 0,
        bytes: last?.bytes ?? 0,
        currentPath: null,
      });
    }
    const base =
      this.latest ??
      (run.rawPartial === null
        ? emptyResult(this.now())
        : prepareResult(run.rawPartial, reuse).result);
    this.emitResult({ ...base, final: true, error });
  }

  private async finishResult(
    run: Run,
    scanned: ScanResult,
    known: ReadonlyMap<string, CachedWorktree>,
    reuse: ReadonlyMap<string, CachedWorktree>,
    settle: () => void,
  ): Promise<void> {
    const { result, worktrees } = prepareResult(scanned, reuse);

    if (scanned.error !== undefined) {
      // The scanner ended the scan itself: report what it gathered, but cache and GC nothing.
      settle();
      if (!run.failedEmitted) {
        const last = run.lastProgress;
        this.emitProgress({
          phase: 'failed',
          error: scanned.error.code,
          repos: last?.repos ?? 0,
          worktrees: last?.worktrees ?? 0,
          bytes: last?.bytes ?? 0,
          currentPath: null,
        });
      }
      this.emitResult({ ...result, final: true });
      return;
    }

    const commonDirs = await this.resolveCommonDirs(worktrees, known);
    const entries: RegisteredItem[] = [];
    for (const w of worktrees) {
      entries.push({
        kind: 'worktree',
        itemId: w.item.itemId,
        realpath: w.realpath,
        repoCommonDir: commonDirs.get(w.item.itemId) ?? '',
        fingerprint: w.fingerprint,
        item: w.item,
      });
    }
    for (const d of result.dockerItems) {
      entries.push({
        kind: 'docker',
        itemId: d.itemId,
        dockerKind: d.dockerKind,
        dockerId: d.dockerId,
        fingerprint: dockerFingerprint(d),
        item: d,
      });
    }

    this.persist(result, worktrees, commonDirs);
    this.registry.replace(entries);
    const final: ScanResult = { ...result, final: true };
    this.latest = final;
    settle();
    this.emitResult(final);
    for (const listener of [...this.listeners]) {
      try {
        listener(final);
      } catch (err) {
        this.opts.logger?.warn('scan-completed listener threw', { error: errName(err) });
      }
    }
  }

  private async resolveCommonDirs(
    worktrees: readonly PreparedWorktree[],
    known: ReadonlyMap<string, CachedWorktree>,
  ): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    const unresolved: PreparedWorktree[] = [];
    for (const w of worktrees) {
      const prior = known.get(w.item.itemId)?.repoCommonDir ?? '';
      out.set(w.item.itemId, prior);
      if (prior === '') unresolved.push(w);
    }
    const resolve = this.opts.resolveRepoCommonDir;
    if (resolve === undefined) return out;
    for (let i = 0; i < unresolved.length; i += RESOLVE_BATCH) {
      await Promise.all(
        unresolved.slice(i, i + RESOLVE_BATCH).map(async (w) => {
          try {
            const dir = await resolve(w.realpath);
            if (dir !== null) out.set(w.item.itemId, dir);
          } catch {
            // Left empty: plan:create resolves it on demand and blocks the item
            // (repo_unresolved) when it still cannot be resolved.
          }
        }),
      );
    }
    return out;
  }

  /** Writes cache rows and runs orphan GC. A cache failure never loses the scan result. */
  private persist(
    result: ScanResult,
    worktrees: readonly PreparedWorktree[],
    commonDirs: ReadonlyMap<string, string>,
  ): void {
    try {
      const scannedAt = this.now();
      for (const w of worktrees) {
        if (w.reused) continue; // keeps its own scannedAt so the size does not outlive the TTL
        this.cache.putWorktreeScan(
          encodeWorktreeRow(w.item, {
            repoCommonDir: commonDirs.get(w.item.itemId) ?? '',
            fingerprint: w.fingerprint,
            volumeMounted: w.volumeMounted,
            scannedAt,
          }),
        );
      }
      for (const d of result.dockerItems) this.cache.putDockerItem(encodeDockerRow(d, scannedAt));
      const meta: ScanMeta = {
        completedAt: scannedAt,
        docker: result.docker,
        deniedPaths: result.deniedPaths,
      };
      this.cache.setSetting(SCAN_META_KEY, JSON.stringify(meta));
      this.cache.gcOrphans({
        complete: true,
        cancelled: false,
        worktreeItemIds: result.worktrees.map((w) => w.itemId),
        ...(result.docker.state === 'ok'
          ? { dockerKeys: result.dockerItems.map((d) => ({ kind: d.dockerKind, id: d.dockerId })) }
          : {}),
      });
      if (this.cache.needsRescan) this.cache.markRescanned();
    } catch (err) {
      this.opts.logger?.warn('could not write the scan cache', { error: errName(err) });
    }
  }
}

function buildSkipList(reuse: ReadonlyMap<string, CachedWorktree>): ScanSkipEntry[] {
  const skip: ScanSkipEntry[] = [];
  for (const row of reuse.values()) {
    if (row.base.sizeBytes === null) continue;
    skip.push({
      itemId: row.itemId,
      fingerprint: row.fingerprint,
      sizeBytes: row.base.sizeBytes,
      breakdown: row.base.breakdown,
      buildDirs: row.base.buildDirs,
    });
    if (skip.length >= MAX_SKIP) break;
  }
  return skip;
}

function emptyResult(now: number): ScanResult {
  return {
    final: false,
    scannedAt: now,
    worktrees: [],
    dockerItems: [],
    docker: NO_DOCKER,
    deniedPaths: [],
  };
}

function errName(err: unknown): string {
  return err instanceof Error ? err.name : typeof err;
}
