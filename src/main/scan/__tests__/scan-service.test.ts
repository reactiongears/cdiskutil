import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { evaluateSafety } from '@lib/safety/evaluate-safety';
import {
  DEFAULT_SETTINGS,
  type DockerItem,
  type ScanProgress,
  type ScannerEvent,
  type ScannerRequest,
  type ScannerResponse,
  type ScanRequest,
  type ScanResult,
  type WorktreeItem,
} from '@shared/contracts';
import { worktreeFingerprint } from '@node/git/read-worktree-state';
import { RpcError, type RequestOptions } from '@node/rpc/port-rpc';
import { openCacheStore, type CacheStore } from '../../cache/cache-store';
import { IpcError } from '../../ipc/gateway';
import { createOperationLock } from '../../operation-lock';
import { createScanService, THROTTLE_INTERVAL_MS, type ScannerClient } from '../scan-service';
import { ScanRegistry } from '../scan-registry';

// ---- fixtures

const WRONG_SAFETY = {
  removable: true,
  needsOverride: false,
  needsTypedConfirm: false,
  verdict: 'Safe',
  tile: 'merged',
  reasons: [],
} as const;

const NO_FLAGS = {
  primary: false,
  merged: false,
  dirty: false,
  unpushed: 0,
  detached: false,
  locked: false,
  prunable: false,
  missing: false,
  stale: false,
} as const;

function wt(realpath: string, over: Partial<WorktreeItem> = {}): WorktreeItem {
  return {
    itemId: `wt:${realpath}`,
    path: realpath,
    repo: 'repo',
    branch: 'main',
    headSha: 'a'.repeat(40),
    flags: { ...NO_FLAGS },
    dirtyFileCount: 0,
    operationInProgress: null,
    lastTouched: 1_000,
    lastTouchedSource: 'head_commit',
    sizeBytes: 100,
    breakdown: [{ path: 'src', sizeBytes: 60 }],
    buildDirs: [],
    safety: { ...WRONG_SAFETY, reasons: [] },
    ahead: 0,
    behind: 0,
    ...over,
  };
}

function dockerImage(over: Partial<DockerItem> = {}): DockerItem {
  return {
    itemId: 'dk:image:a1b2c3d4e5f6',
    dockerKind: 'image',
    dockerId: 'a1b2c3d4e5f6',
    name: 'node:22',
    sizeBytes: 5_000,
    inUse: false,
    createdAt: '2026-01-01T00:00:00Z',
    meta: {},
    safety: { ...WRONG_SAFETY, reasons: [] },
    ...over,
  };
}

function scanResult(over: Partial<ScanResult> = {}): ScanResult {
  return {
    final: true,
    scannedAt: 1,
    worktrees: [],
    dockerItems: [],
    docker: { state: 'ok', contextName: 'default', daemonId: 'd', vmDiskBytes: null },
    deniedPaths: [],
    ...over,
  };
}

function progressEvent(requestId: string, bytes = 0): ScannerEvent {
  return {
    type: 'progress',
    requestId,
    progress: { phase: 'size', repos: 1, worktrees: 1, bytes, currentPath: null },
  };
}

function fakeScanner() {
  const listeners = new Set<(event: ScannerEvent) => void>();
  const requests: ScannerRequest[] = [];
  let settle: { resolve: (r: ScannerResponse) => void; reject: (e: unknown) => void } | null = null;
  const client: ScannerClient = {
    request: vi.fn((payload: ScannerRequest, options?: RequestOptions) => {
      requests.push(payload);
      return new Promise<ScannerResponse>((resolve, reject) => {
        settle = { resolve, reject };
        options?.signal?.addEventListener('abort', () => reject(new RpcError('CANCELLED')), {
          once: true,
        });
      });
    }),
    onEvent: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return {
    client,
    requests,
    listenerCount: () => listeners.size,
    get scanRequest(): ScanRequest {
      const last = requests.at(-1);
      if (last?.type !== 'scan') throw new Error('no scan request yet');
      return last;
    },
    emit: (event: ScannerEvent) => listeners.forEach((l) => l(event)),
    resolveResult(result: ScanResult) {
      const last = requests.at(-1);
      if (last?.type !== 'scan') throw new Error('no scan request yet');
      settle?.resolve({ type: 'result', requestId: last.requestId, result });
    },
    reject: (err: unknown) => settle?.reject(err),
  };
}

async function ticks(n = 30): Promise<void> {
  for (let i = 0; i < n; i += 1) await Promise.resolve();
}

const dirs: string[] = [];

function setup(
  options: {
    cache?: CacheStore;
    dir?: string;
    resolveRepoCommonDir?: (realpath: string) => Promise<string | null>;
  } = {},
) {
  const dir = options.dir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'cdu-scan-'));
  if (options.dir === undefined) dirs.push(dir);
  const cache = options.cache ?? openCacheStore({ userDataDir: dir });
  const lock = createOperationLock();
  const registry = new ScanRegistry();
  const scanner = fakeScanner();
  const progress: Array<{ at: number; value: ScanProgress }> = [];
  const results: Array<{ at: number; value: ScanResult }> = [];
  const service = createScanService({
    cache,
    lock,
    scanner: scanner.client,
    registry,
    getSettings: () => ({ ...DEFAULT_SETTINGS, devRoots: ['/dev/root'] }),
    getToolPaths: () => ({ gitPath: '/usr/bin/git', dockerPath: null }),
    emitProgress: (value) => progress.push({ at: Date.now(), value }),
    emitResult: (value) => results.push({ at: Date.now(), value }),
    ...(options.resolveRepoCommonDir ? { resolveRepoCommonDir: options.resolveRepoCommonDir } : {}),
  });
  return { dir, cache, lock, registry, scanner, progress, results, service };
}

async function startScan(ctx: ReturnType<typeof setup>, force = true) {
  const out = ctx.service.start({ force });
  await ticks();
  return out;
}

beforeEach(() => {
  vi.useRealTimers();
});

afterEach(() => {
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('scan:start', () => {
  it('returns cached for a fresh cache without asking the scanner, and scans when forced', async () => {
    const first = setup();
    await startScan(first);
    first.scanner.resolveResult(scanResult({ worktrees: [wt('/r/a')] }));
    await ticks();
    expect(first.service.isScanning()).toBe(false);

    // A second service over the same database finds the fresh rows at startup.
    const second = setup({ cache: first.cache });
    expect(second.service.start({ force: false })).toEqual({ status: 'cached' });
    expect(second.scanner.requests).toHaveLength(0);
    expect(second.registry.has('wt:/r/a')).toBe(true);
    expect(second.service.current().result?.worktrees).toHaveLength(1);

    expect(second.service.start({ force: true })).toEqual({ status: 'started' });
    await ticks();
    expect(second.scanner.requests).toHaveLength(1);
    expect(second.scanner.scanRequest.skip).toEqual([]);
    expect(second.scanner.scanRequest.devRoots).toEqual(['/dev/root']);
  });

  it('returns already_running for a second start during a scan', async () => {
    const ctx = setup();
    expect(await startScan(ctx)).toEqual({ status: 'started' });
    expect(ctx.service.start({ force: true })).toEqual({ status: 'already_running' });
    expect(ctx.service.start({ force: false })).toEqual({ status: 'already_running' });
    expect(ctx.scanner.requests).toHaveLength(1);
    expect(ctx.service.isScanning()).toBe(true);
  });

  it('is BUSY while a cleanup holds the operation lock', () => {
    const ctx = setup();
    const release = ctx.lock.tryAcquire('cleanup');
    expect(release).not.toBeNull();
    let error: unknown;
    try {
      ctx.service.start({ force: true });
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(IpcError);
    expect((error as IpcError).code).toBe('BUSY');
    expect(ctx.scanner.requests).toHaveLength(0);

    release?.();
    expect(ctx.service.start({ force: true })).toEqual({ status: 'started' });
  });

  it('holds the lock while scanning so a cleanup cannot start, then releases it', async () => {
    const ctx = setup();
    await startScan(ctx);
    expect(ctx.lock.heldBy()).toBe('scan');
    expect(ctx.lock.tryAcquire('cleanup')).toBeNull();
    ctx.scanner.resolveResult(scanResult());
    await ticks();
    expect(ctx.lock.heldBy()).toBeNull();
  });

  it('reuses fresh unchanged cache rows unless forced', async () => {
    const first = setup();
    await startScan(first);
    first.scanner.resolveResult(scanResult({ worktrees: [wt('/r/a', { sizeBytes: 500 })] }));
    await ticks();

    // needsRescan makes the cache count as not fresh while its rows are still readable.
    const stale = new Proxy(first.cache, {
      get(target, prop) {
        if (prop === 'needsRescan') return true;
        const value = Reflect.get(target, prop, target) as unknown;
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const second = setup({ cache: stale });
    expect(await startScan(second, false)).toEqual({ status: 'started' });
    const [entry] = second.scanner.scanRequest.skip ?? [];
    expect(entry?.itemId).toBe('wt:/r/a');
    expect(entry?.sizeBytes).toBe(500);

    // The scanner did not measure it again (size null): the cached size fills in.
    second.scanner.resolveResult(scanResult({ worktrees: [wt('/r/a', { sizeBytes: null })] }));
    await ticks();
    expect(second.results.at(-1)?.value.worktrees[0]?.sizeBytes).toBe(500);

    const third = setup({ cache: stale });
    await startScan(third, true);
    expect(third.scanner.scanRequest.skip).toEqual([]);
    third.scanner.resolveResult(scanResult({ worktrees: [wt('/r/a', { sizeBytes: null })] }));
    await ticks();
    expect(third.results.at(-1)?.value.worktrees[0]?.sizeBytes).toBeNull();
  });
});

describe('throttling', () => {
  it('emits at most 10 progress and 10 partial events per second under a 1,000-event burst and always delivers the final result', async () => {
    vi.useFakeTimers({ now: 5_000_000 });
    const ctx = setup();
    await startScan(ctx);
    const requestId = ctx.scanner.scanRequest.requestId;

    for (let i = 0; i < 1000; i += 1) {
      ctx.scanner.emit(progressEvent(requestId, i));
      ctx.scanner.emit({
        type: 'partial',
        requestId,
        result: scanResult({ final: false, worktrees: [wt('/r/a', { sizeBytes: i })] }),
      });
      await vi.advanceTimersByTimeAsync(1);
    }

    const maxInWindow = (stamps: number[]): number =>
      Math.max(...stamps.map((s) => stamps.filter((t) => t >= s && t < s + 1000).length));
    expect(ctx.progress.length).toBeGreaterThan(1);
    expect(maxInWindow(ctx.progress.map((p) => p.at))).toBeLessThanOrEqual(10);
    expect(maxInWindow(ctx.results.map((r) => r.at))).toBeLessThanOrEqual(10);
    expect(THROTTLE_INTERVAL_MS).toBeGreaterThanOrEqual(100);

    ctx.scanner.resolveResult(scanResult({ worktrees: [wt('/r/a', { sizeBytes: 1000 })] }));
    await vi.advanceTimersByTimeAsync(1000);
    const last = ctx.results.at(-1)?.value;
    expect(last?.final).toBe(true);
    expect(last?.worktrees[0]?.sizeBytes).toBe(1000);
    // Nothing trails the final result.
    expect(ctx.results.filter((r) => r.value.final)).toHaveLength(1);
  });
});

describe('safety', () => {
  it('attaches evaluateSafety(item, fresh) to every emitted item', async () => {
    const ctx = setup();
    await startScan(ctx);
    const requestId = ctx.scanner.scanRequest.requestId;
    const dirty = wt('/r/dirty', {
      flags: { ...NO_FLAGS, dirty: true },
      dirtyFileCount: 3,
    });
    const primary = wt('/r/main', { flags: { ...NO_FLAGS, primary: true } });
    const merged = wt('/r/merged', { flags: { ...NO_FLAGS, merged: true } });
    const image = dockerImage();

    ctx.scanner.emit({
      type: 'partial',
      requestId,
      result: scanResult({ final: false, worktrees: [dirty] }),
    });
    ctx.scanner.resolveResult(
      scanResult({ worktrees: [dirty, primary, merged], dockerItems: [image] }),
    );
    await ticks();

    const final = ctx.results.at(-1)?.value;
    const strip = (w: WorktreeItem): Omit<WorktreeItem, 'safety'> => {
      const { safety, ...rest } = w;
      void safety;
      return rest;
    };
    const fresh = (w: WorktreeItem) =>
      ({
        kind: 'worktree',
        ...w.flags,
        operationInProgress: false,
        volumeMounted: true,
      }) as const;
    for (const source of [dirty, primary, merged]) {
      const emitted = final?.worktrees.find((w) => w.itemId === source.itemId);
      expect(emitted?.safety).toEqual(evaluateSafety(strip(source), fresh(source)));
    }
    expect(final?.worktrees.map((w) => w.safety.verdict)).toEqual(['Review', 'Keep', 'Safe']);
    const dockerOut = final?.dockerItems[0];
    expect(dockerOut?.safety).toEqual(
      evaluateSafety({ ...image, safety: undefined } as never, {
        kind: 'docker',
        dockerKind: 'image',
        inUse: false,
        databaseSignal: false,
        daemonOk: true,
      }),
    );
    // The partial that went out first was evaluated too.
    const partial = ctx.results.find((r) => !r.value.final)?.value;
    expect(partial?.worktrees[0]?.safety.verdict).toBe('Review');
  });
});

describe('failure, cancel and completion', () => {
  it.each([
    ['TIMEOUT', 'scanner timeout'],
    ['INTERNAL', 'scanner crash'],
  ] as const)(
    'on %s (%s) releases the lock, emits phase failed, then a final result with an error',
    async (code, _label) => {
      void _label;
      const ctx = setup();
      const completed = vi.fn();
      ctx.service.onScanCompleted(completed);
      await startScan(ctx);
      ctx.scanner.emit(progressEvent(ctx.scanner.scanRequest.requestId, 42));
      ctx.scanner.reject(new RpcError(code, 'scanner went away'));
      await ticks();

      expect(ctx.lock.heldBy()).toBeNull();
      expect(ctx.service.isScanning()).toBe(false);
      const failed = ctx.progress.at(-1)?.value;
      expect(failed).toMatchObject({ phase: 'failed', error: code, bytes: 42 });
      const final = ctx.results.at(-1)?.value;
      expect(final).toMatchObject({ final: true, error: { code } });
      expect(completed).not.toHaveBeenCalled();
      expect(ctx.scanner.listenerCount()).toBe(0);

      // The next scan can start.
      expect(ctx.service.start({ force: true })).toEqual({ status: 'started' });
    },
  );

  it('reports a scanner error reply as a failure', async () => {
    const ctx = setup();
    await startScan(ctx);
    ctx.scanner.reject(new Error('boom'));
    await ticks();
    expect(ctx.progress.at(-1)?.value).toMatchObject({ phase: 'failed', error: 'INTERNAL' });
    expect(ctx.results.at(-1)?.value.error?.code).toBe('INTERNAL');
  });

  it('passes through a scan the scanner itself failed, without caching or GC', async () => {
    const ctx = setup();
    ctx.cache.putWorktreeScan({
      itemId: 'wt:/r/old',
      path: '/r/old',
      repoCommonDir: '/r/old/.git',
      headSha: 'b'.repeat(40),
      branch: null,
      flagsJson: '{}',
      sizeBytes: null,
      breakdownJson: '{}',
      lastModified: 1,
      scannedAt: Date.now(),
    });
    await startScan(ctx);
    const requestId = ctx.scanner.scanRequest.requestId;
    ctx.scanner.emit({
      type: 'progress',
      requestId,
      progress: {
        phase: 'failed',
        error: 'TOOL_MISSING',
        repos: 0,
        worktrees: 0,
        bytes: 0,
        currentPath: null,
      },
    });
    ctx.scanner.resolveResult(
      scanResult({ error: { code: 'TOOL_MISSING', message: 'git was not found' } }),
    );
    await ticks();
    expect(ctx.progress.filter((p) => p.value.phase === 'failed')).toHaveLength(1);
    expect(ctx.results.at(-1)?.value).toMatchObject({
      final: true,
      error: { code: 'TOOL_MISSING' },
    });
    expect(ctx.lock.heldBy()).toBeNull();
    expect(ctx.cache.getWorktreeScan('wt:/r/old')).toBeDefined();
  });

  it('cancels with a non-final state, releases the lock and skips GC', async () => {
    const ctx = setup();
    const completed = vi.fn();
    ctx.service.onScanCompleted(completed);
    const orphan = {
      itemId: 'wt:/r/orphan',
      path: '/r/orphan',
      repoCommonDir: '/r/.git',
      headSha: 'c'.repeat(40),
      branch: null,
      flagsJson: '{}',
      sizeBytes: null,
      breakdownJson: '{}',
      lastModified: 1,
      scannedAt: Date.now(),
    };
    ctx.cache.putWorktreeScan(orphan);

    await startScan(ctx);
    expect(ctx.service.cancel()).toBe(true);
    expect(ctx.service.cancel()).toBe(false);
    await ticks();

    expect(ctx.lock.heldBy()).toBeNull();
    expect(ctx.service.isScanning()).toBe(false);
    expect(ctx.results.at(-1)?.value.final).toBe(false);
    expect(ctx.results.at(-1)?.value.error).toBeUndefined();
    expect(ctx.cache.getWorktreeScan('wt:/r/orphan')).toBeDefined();
    expect(completed).not.toHaveBeenCalled();
    expect(ctx.service.cancel()).toBe(false);
  });

  it('fires onScanCompleted exactly once per completed scan and garbage-collects orphans', async () => {
    const ctx = setup();
    ctx.cache.putWorktreeScan({
      itemId: 'wt:/r/orphan',
      path: '/r/orphan',
      repoCommonDir: '/r/.git',
      headSha: 'c'.repeat(40),
      branch: null,
      flagsJson: '{}',
      sizeBytes: null,
      breakdownJson: '{}',
      lastModified: 1,
      scannedAt: Date.now(),
    });
    const completed = vi.fn();
    const off = ctx.service.onScanCompleted(completed);
    await startScan(ctx);
    ctx.scanner.resolveResult(scanResult({ worktrees: [wt('/r/a')] }));
    await ticks();

    expect(completed).toHaveBeenCalledTimes(1);
    expect(completed.mock.calls[0]?.[0]).toMatchObject({ final: true });
    expect(ctx.cache.getWorktreeScan('wt:/r/orphan')).toBeUndefined();
    expect(ctx.cache.getWorktreeScan('wt:/r/a')).toBeDefined();

    await startScan(ctx);
    ctx.scanner.resolveResult(scanResult({ worktrees: [wt('/r/a')] }));
    await ticks();
    expect(completed).toHaveBeenCalledTimes(2);
    off();
    await startScan(ctx);
    ctx.scanner.resolveResult(scanResult());
    await ticks();
    expect(completed).toHaveBeenCalledTimes(2);
  });

  it('keeps Docker rows when the daemon was unavailable', async () => {
    const ctx = setup();
    await startScan(ctx);
    ctx.scanner.resolveResult(scanResult({ dockerItems: [dockerImage()] }));
    await ticks();
    expect(ctx.cache.listDockerItems()).toHaveLength(1);

    await startScan(ctx);
    ctx.scanner.resolveResult(
      scanResult({
        docker: { state: 'not_running', contextName: null, daemonId: null, vmDiskBytes: null },
      }),
    );
    await ticks();
    expect(ctx.cache.listDockerItems()).toHaveLength(1);
  });
});

describe('registry and scan:current', () => {
  it('registers every item with its realpath, repo common dir and fingerprint', async () => {
    const resolveRepoCommonDir = vi.fn(async (real: string) => `${real}/.git`);
    const ctx = setup({ resolveRepoCommonDir });
    await startScan(ctx);
    const item = wt('/r/a', { headSha: 'd'.repeat(40), dirtyFileCount: 2 });
    ctx.scanner.resolveResult(scanResult({ worktrees: [item], dockerItems: [dockerImage()] }));
    await ticks();

    const entry = ctx.registry.getWorktree('wt:/r/a');
    expect(entry).toMatchObject({
      kind: 'worktree',
      realpath: '/r/a',
      repoCommonDir: '/r/a/.git',
      fingerprint: worktreeFingerprint('/r/a', 'd'.repeat(40), NO_FLAGS, 2, null),
    });
    expect(ctx.registry.getDocker('dk:image:a1b2c3d4e5f6')?.fingerprint).toBe(
      'a1b2c3d4e5f6:2026-01-01T00:00:00Z',
    );
    expect(ctx.registry.getWorktree('dk:image:a1b2c3d4e5f6')).toBeUndefined();
    expect(ctx.cache.getWorktreeScan('wt:/r/a')?.repoCommonDir).toBe('/r/a/.git');

    // A restart rebuilds the same registry entries from the cache.
    const restarted = setup({ cache: ctx.cache });
    expect(restarted.registry.getWorktree('wt:/r/a')).toMatchObject({
      realpath: '/r/a',
      repoCommonDir: '/r/a/.git',
      fingerprint: entry?.fingerprint,
    });
    expect(restarted.registry.getDocker('dk:image:a1b2c3d4e5f6')?.item.safety).toEqual(
      ctx.registry.getDocker('dk:image:a1b2c3d4e5f6')?.item.safety,
    );
  });

  it('reports progress and the latest partial while running', async () => {
    const ctx = setup();
    expect(ctx.service.current()).toEqual({ running: false, progress: null, result: null });
    await startScan(ctx);
    const requestId = ctx.scanner.scanRequest.requestId;
    ctx.scanner.emit(progressEvent(requestId, 7));
    ctx.scanner.emit({
      type: 'partial',
      requestId,
      result: scanResult({ final: false, worktrees: [wt('/r/a')] }),
    });
    const current = ctx.service.current();
    expect(current.running).toBe(true);
    expect(current.progress?.bytes).toBe(7);
    expect(current.result?.final).toBe(false);
    ctx.scanner.resolveResult(scanResult({ worktrees: [wt('/r/a')] }));
    await ticks();
    expect(ctx.service.current()).toMatchObject({ running: false, progress: null });
    expect(ctx.service.current().result?.final).toBe(true);
  });

  it('ignores events that belong to another request', async () => {
    const ctx = setup();
    await startScan(ctx);
    ctx.scanner.emit(progressEvent('someone-else', 1));
    expect(ctx.progress).toHaveLength(0);
  });
});

describe('applyCleanupResult', () => {
  it('drops removed items, replaces cleared worktrees, keeps scannedAt and re-emits a final result', async () => {
    const ctx = setup();
    const completed = vi.fn();
    ctx.service.onScanCompleted(completed);
    await startScan(ctx);
    ctx.scanner.resolveResult(
      scanResult({
        scannedAt: 42,
        worktrees: [wt('/r/a'), wt('/r/b'), wt('/r/c')],
        dockerItems: [dockerImage()],
      }),
    );
    await ticks();
    const before = ctx.service.current().result;
    const scannedAt = before?.scannedAt;
    expect(before?.worktrees).toHaveLength(3);
    const emittedBefore = ctx.results.length;
    completed.mockClear();

    const cleared = { ...(before?.worktrees[2] as WorktreeItem), sizeBytes: 40, breakdown: [] };
    ctx.service.applyCleanupResult({
      removedItemIds: ['wt:/r/a', 'dk:image:a1b2c3d4e5f6'],
      updatedWorktrees: [cleared],
    });

    const after = ctx.service.current().result;
    expect(after?.final).toBe(true);
    expect(after?.scannedAt).toBe(scannedAt);
    expect(after?.worktrees.map((w) => w.itemId)).toEqual(['wt:/r/b', 'wt:/r/c']);
    expect(after?.worktrees[1]).toEqual(cleared);
    expect(after?.dockerItems).toEqual([]);
    expect(after?.docker).toEqual(before?.docker);
    // Re-emitted once as scan:result; not a completed scan (plans stay valid).
    expect(ctx.results.slice(emittedBefore).map((r) => r.value)).toEqual([after]);
    expect(completed).not.toHaveBeenCalled();
    expect(ctx.service.start({ force: false })).toEqual({ status: 'cached' });
  });

  it('never lets a later scan emit the pre-cleanup snapshot: a failed or cancelled scan falls back to the corrected result', async () => {
    const ctx = setup();
    await startScan(ctx);
    ctx.scanner.resolveResult(scanResult({ worktrees: [wt('/r/a'), wt('/r/b')] }));
    await ticks();
    ctx.service.applyCleanupResult({ removedItemIds: ['wt:/r/a'], updatedWorktrees: [] });
    const names = (r: ScanResult | null | undefined) => r?.worktrees.map((w) => w.itemId);

    // The scan after the cleanup fails: its final re-emits the last good result, minus the removal.
    await startScan(ctx);
    ctx.scanner.reject(new RpcError('TIMEOUT', 'scanner went away'));
    await ticks();
    expect(ctx.results.at(-1)?.value).toMatchObject({ final: true, error: { code: 'TIMEOUT' } });
    expect(names(ctx.results.at(-1)?.value)).toEqual(['wt:/r/b']);

    // Same for a cancelled one.
    await startScan(ctx);
    ctx.service.cancel();
    await ticks();
    expect(ctx.results.at(-1)?.value.final).toBe(false);
    expect(names(ctx.results.at(-1)?.value)).toEqual(['wt:/r/b']);
    expect(names(ctx.service.current().result)).toEqual(['wt:/r/b']);
  });

  it('emits nothing after a scan result: a trailing throttled partial dies with its scan', async () => {
    vi.useFakeTimers();
    const ctx = setup();
    await startScan(ctx);
    const requestId = ctx.scanner.scanRequest.requestId;
    const partial = (path: string): ScannerEvent => ({
      type: 'partial',
      requestId,
      result: scanResult({ final: false, worktrees: [wt(path)] }),
    });
    ctx.scanner.emit(partial('/r/old')); // leading edge: goes out now
    ctx.scanner.emit(partial('/r/stale')); // parked behind a trailing timer
    ctx.scanner.resolveResult(scanResult({ scannedAt: 9, worktrees: [wt('/r/new')] }));
    await ticks();
    const emitted = ctx.results.length;
    expect(ctx.results.at(-1)?.value).toMatchObject({ final: true, scannedAt: 9 });

    // The cleanup that follows removes /r/new; the timer must not resurrect anything over it.
    ctx.service.applyCleanupResult({ removedItemIds: ['wt:/r/new'], updatedWorktrees: [] });
    await vi.advanceTimersByTimeAsync(THROTTLE_INTERVAL_MS * 20);
    const after = ctx.results.slice(emitted).map((r) => r.value);
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ final: true, scannedAt: 9, worktrees: [] });
    expect(ctx.results.at(-1)?.value.worktrees).toEqual([]);
  });

  it('does nothing without a current result or without changes', async () => {
    const ctx = setup();
    ctx.service.applyCleanupResult({ removedItemIds: ['wt:/r/a'], updatedWorktrees: [] });
    expect(ctx.service.current().result).toBeNull();
    expect(ctx.results).toHaveLength(0);

    await startScan(ctx);
    ctx.scanner.resolveResult(scanResult({ worktrees: [wt('/r/a')] }));
    await ticks();
    const count = ctx.results.length;
    ctx.service.applyCleanupResult({ removedItemIds: [], updatedWorktrees: [] });
    expect(ctx.results).toHaveLength(count);
  });
});
