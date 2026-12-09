import { useEffect, useRef } from 'react';
import type { ScanProgress, ScanResult } from '@shared/contracts';
import { useClient } from '../ipc/client';
import { useScanStore } from './scan-store';
import { useUiStore } from './ui-store';

/** Progress events reach the store at most 10 times a second (spec 3.4). */
export const PROGRESS_MIN_INTERVAL_MS = 100;

export interface Throttled<T> {
  (value: T): void;
  /** Drops a pending trailing call. */
  cancel: () => void;
}

/** Leading + trailing throttle: the first value goes through now, the newest one lands later. */
export function throttle<T>(fn: (value: T) => void, intervalMs: number): Throttled<T> {
  let lastRun = Number.NEGATIVE_INFINITY;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let pending: { value: T } | null = null;

  const run = (value: T): void => {
    lastRun = Date.now();
    fn(value);
  };
  const throttled = ((value: T): void => {
    const wait = lastRun + intervalMs - Date.now();
    if (wait <= 0 && timer === null) {
      run(value);
      return;
    }
    pending = { value };
    timer ??= setTimeout(
      () => {
        timer = null;
        const next = pending;
        pending = null;
        if (next) run(next.value);
      },
      Math.max(wait, 0),
    );
  }) as Throttled<T>;
  throttled.cancel = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    pending = null;
  };
  return throttled;
}

/**
 * Stores a scan:result. A final, error-free one also reconciles selection, queue and an open
 * review sheet; the sheet is only marked stale when the result is actually new (a cached
 * re-emission carries the same scannedAt and changes nothing).
 */
export function applyScanResult(result: ScanResult): void {
  const scan = useScanStore.getState();
  const previous = scan.result;
  const isNew = !(previous?.final === true && previous.scannedAt === result.scannedAt);
  scan.setResult(result);
  if (result.final) useUiStore.getState().reconcileScan(result, { markStale: isNew });
}

export interface UseScanSubscriptionOptions {
  /** Start one non-forced scan at launch when scan:current is empty. */
  autoScan: boolean;
}

/**
 * Mount once at the app root. Subscribes to scan:progress and scan:result, loads scan:current,
 * and, when nothing is cached and autoScan is on, starts a single scan:start({force:false}).
 */
export function useScanSubscription({ autoScan }: UseScanSubscriptionOptions): void {
  const client = useClient();
  const currentLoaded = useScanStore((state) => state.currentLoaded);
  const autoStarted = useRef(false);

  useEffect(() => {
    const progress = throttle((value: ScanProgress) => {
      useScanStore.getState().setProgress(value);
    }, PROGRESS_MIN_INTERVAL_MS);
    // Subscribe before reading scan:current so no event falls in the gap.
    const offProgress = client.onScanProgress(progress);
    const offResult = client.onScanResult((result) => {
      if (result.final) progress.cancel();
      applyScanResult(result);
    });
    let cancelled = false;
    void client.scanCurrent().then((outcome) => {
      if (cancelled) return;
      const scan = useScanStore.getState();
      if (outcome.ok) scan.setCurrent(outcome.value);
      else {
        scan.setCurrent({ running: false, progress: null, result: null });
        scan.setError(outcome.error);
      }
    });
    return () => {
      cancelled = true;
      progress.cancel();
      offProgress();
      offResult();
    };
  }, [client]);

  useEffect(() => {
    if (!autoScan || !currentLoaded || autoStarted.current) return;
    const { result, status } = useScanStore.getState();
    if (result !== null || status === 'running') return;
    autoStarted.current = true;
    void client.scanStart({ force: false }).then((outcome) => {
      const scan = useScanStore.getState();
      if (!outcome.ok) scan.setError(outcome.error);
      else if (outcome.value.status !== 'cached' && scan.status !== 'ready') scan.setStarting();
    });
  }, [autoScan, currentLoaded, client]);
}
