import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  CleanupProgress,
  CleanupRunResult,
  ExecReason,
  ExecStatus,
  ItemId,
} from '@shared/contracts';
import type { CduClient } from '../../ipc/client';

/** An item's place in the run: waiting, in progress, or the final status main reported. */
export type ItemRunState = 'pending' | 'running' | ExecStatus;

export interface RunItemView {
  itemId: ItemId;
  state: ItemRunState;
  reason?: ExecReason;
  stderrSummary?: string;
  measuredFreedBytes?: number;
}

export interface CleanupRunView {
  /** The run being followed; null until cleanup:execute (or cleanup:current) names one. */
  runId: string | null;
  /** Per item, in the order main reported them. */
  items: readonly RunItemView[];
  /** Set when cleanup:result arrived for the followed run. */
  result: CleanupRunResult | null;
  /** Cancel was requested; the run stops after the current item. */
  cancelling: boolean;
  /** Reattaching found no run and no result: it ended while this window was away. */
  lost: boolean;
}

export interface CleanupRun extends CleanupRunView {
  /** Follows a run main has started. Events already buffered for it are applied at once. */
  attach: (runId: string) => void;
  cancel: () => void;
  /** Stops following the current run and forgets its view (a retry starts a new one). */
  reset: () => void;
}

interface RunBuffer {
  progress: Map<ItemId, CleanupProgress>;
  result: CleanupRunResult | null;
}

const RANK: Record<CleanupProgress['state'], number> = {
  queued: 0,
  running: 1,
  removed: 2,
  already_gone: 2,
  skipped_changed: 2,
  skipped_blocked: 2,
  skipped_cancelled: 2,
  failed: 2,
  partial: 2,
};

const EMPTY_VIEW: CleanupRunView = {
  runId: null,
  items: [],
  result: null,
  cancelling: false,
  lost: false,
};

function viewOf(
  runId: string,
  buffer: RunBuffer | undefined,
): Omit<CleanupRunView, 'cancelling' | 'lost'> {
  const items = new Map<ItemId, RunItemView>();
  for (const progress of buffer?.progress.values() ?? []) {
    items.set(progress.itemId, {
      itemId: progress.itemId,
      state: progress.state === 'queued' ? 'pending' : progress.state,
      ...(progress.measuredFreedBytes === undefined
        ? {}
        : { measuredFreedBytes: progress.measuredFreedBytes }),
    });
  }
  const result = buffer?.result ?? null;
  // The final result carries what progress events do not: the reason and the stderr summary.
  for (const entry of result?.results ?? []) {
    items.set(entry.itemId, {
      itemId: entry.itemId,
      state: entry.status,
      ...(entry.reason === undefined ? {} : { reason: entry.reason }),
      ...(entry.stderrSummary === undefined ? {} : { stderrSummary: entry.stderrSummary }),
      ...(entry.measuredFreedBytes === undefined
        ? {}
        : { measuredFreedBytes: entry.measuredFreedBytes }),
    });
  }
  return { runId, items: [...items.values()], result };
}

export interface UseCleanupRunOptions {
  client: CduClient;
  /**
   * True when the sheet mounts already past Review (a renderer reload mid-run): ask
   * cleanup:current for the active run and follow it.
   */
  reattach: boolean;
}

/**
 * Follows one cleanup run. The progress and result subscriptions are made when the hook mounts,
 * so they exist before cleanup:execute is called; every event is buffered by runId, which makes
 * an event that arrives before execute resolves (or before the runId is known) harmless.
 */
export function useCleanupRun({ client, reattach }: UseCleanupRunOptions): CleanupRun {
  const [view, setView] = useState<CleanupRunView>(EMPTY_VIEW);
  const buffers = useRef(new Map<string, RunBuffer>());
  const activeRunId = useRef<string | null>(null);
  const lastResultRunId = useRef<string | null>(null);

  const bufferFor = useCallback((runId: string): RunBuffer => {
    const existing = buffers.current.get(runId);
    if (existing) return existing;
    const created: RunBuffer = { progress: new Map(), result: null };
    buffers.current.set(runId, created);
    return created;
  }, []);

  const publish = useCallback(() => {
    const runId = activeRunId.current;
    if (runId === null) return;
    const next = viewOf(runId, buffers.current.get(runId));
    setView((previous) => ({ ...previous, ...next, lost: false }));
  }, []);

  const record = useCallback(
    (progress: CleanupProgress): void => {
      const buffer = bufferFor(progress.runId);
      const known = buffer.progress.get(progress.itemId);
      // Never move an item backwards: a snapshot from cleanup:current can trail a live event.
      if (known && RANK[known.state] > RANK[progress.state]) return;
      buffer.progress.set(progress.itemId, progress);
    },
    [bufferFor],
  );

  useEffect(() => {
    const offProgress = client.onCleanupProgress((progress) => {
      record(progress);
      if (progress.runId === activeRunId.current) publish();
    });
    const offResult = client.onCleanupResult((result) => {
      bufferFor(result.runId).result = result;
      lastResultRunId.current = result.runId;
      if (result.runId === activeRunId.current) publish();
    });
    return () => {
      offProgress();
      offResult();
    };
  }, [client, record, bufferFor, publish]);

  const attach = useCallback(
    (runId: string): void => {
      activeRunId.current = runId;
      publish();
    },
    [publish],
  );

  useEffect(() => {
    if (!reattach) return undefined;
    let active = true;
    client
      .cleanupCurrent()
      .then((current) => {
        if (!active || activeRunId.current !== null) return;
        if (current.ok && current.value) {
          for (const progress of current.value.progress) record(progress);
          attach(current.value.runId);
          return;
        }
        // No run is active. Its result may already have arrived; otherwise it is gone.
        if (lastResultRunId.current !== null) {
          attach(lastResultRunId.current);
          return;
        }
        setView((previous) => ({ ...previous, lost: true }));
      })
      .catch(() => {
        if (active && activeRunId.current === null) {
          setView((previous) => ({ ...previous, lost: true }));
        }
      });
    return () => {
      active = false;
    };
  }, [client, reattach, record, attach]);

  const cancel = useCallback((): void => {
    setView((previous) => ({ ...previous, cancelling: true }));
    client.cleanupCancel().catch(() => undefined);
  }, [client]);

  const reset = useCallback((): void => {
    activeRunId.current = null;
    setView(EMPTY_VIEW);
  }, []);

  return { ...view, attach, cancel, reset };
}
