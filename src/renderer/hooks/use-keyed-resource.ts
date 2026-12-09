import { useCallback, useEffect, useSyncExternalStore } from 'react';
import type { AppError, IpcResult } from '@shared/contracts';

export type ResourceStatus = 'loading' | 'ready' | 'error';

export interface ResourceSnapshot<T> {
  status: ResourceStatus;
  /** Last good value; kept while a refetch runs or after one fails. */
  data: T | undefined;
  error: AppError | null;
  /** data is shown but a refetch is running or the entry was invalidated. */
  stale: boolean;
}

export interface KeyedResource<T> extends ResourceSnapshot<T> {
  refetch: () => void;
}

type Fetcher = () => Promise<IpcResult<unknown>>;

interface Entry {
  snapshot: ResourceSnapshot<unknown>;
  fetcher: Fetcher;
  inFlight: boolean;
  fetched: boolean;
  invalidated: boolean;
  listeners: Set<() => void>;
}

const cache = new Map<string, Entry>();

const IDLE_SNAPSHOT: ResourceSnapshot<never> = {
  status: 'loading',
  data: undefined,
  error: null,
  stale: false,
};

function entryFor(key: string, fetcher: Fetcher): Entry {
  let entry = cache.get(key);
  if (!entry) {
    entry = {
      snapshot: { status: 'loading', data: undefined, error: null, stale: false },
      fetcher,
      inFlight: false,
      fetched: false,
      invalidated: false,
      listeners: new Set(),
    };
    cache.set(key, entry);
  }
  return entry;
}

function publish(entry: Entry, next: Partial<ResourceSnapshot<unknown>>): void {
  entry.snapshot = { ...entry.snapshot, ...next };
  for (const listener of [...entry.listeners]) listener();
}

function toError(thrown: unknown): AppError {
  return {
    code: 'INTERNAL',
    message: thrown instanceof Error ? thrown.message.slice(0, 1000) : 'The request failed.',
  };
}

/** One fetch per key at a time: callers arriving while one is in flight share its result. */
function load(entry: Entry): void {
  if (entry.inFlight) return;
  entry.inFlight = true;
  entry.invalidated = false;
  const hasData = entry.snapshot.data !== undefined;
  publish(entry, { status: hasData ? 'ready' : 'loading', stale: hasData, error: null });

  const settle = (outcome: IpcResult<unknown> | { thrown: AppError }): void => {
    entry.inFlight = false;
    entry.fetched = true;
    if ('thrown' in outcome) {
      publish(entry, { status: 'error', error: outcome.thrown, stale: false });
    } else if (outcome.ok) {
      publish(entry, { status: 'ready', data: outcome.value, error: null, stale: false });
    } else {
      publish(entry, { status: 'error', error: outcome.error, stale: false });
    }
    // Invalidated mid-flight: the result is already out of date, so fetch again.
    if (entry.invalidated) load(entry);
  };

  let promise: Promise<IpcResult<unknown>>;
  try {
    promise = entry.fetcher();
  } catch (thrown) {
    settle({ thrown: toError(thrown) });
    return;
  }
  promise.then(settle, (thrown: unknown) => {
    settle({ thrown: toError(thrown) });
  });
}

function needsFetch(entry: Entry): boolean {
  return (
    !entry.inFlight && (!entry.fetched || entry.invalidated || entry.snapshot.status === 'error')
  );
}

/** Marks a key's data stale; it refetches now if a component is showing it. */
export function invalidateResource(key: string): void {
  const entry = cache.get(key);
  if (!entry) return;
  entry.invalidated = true;
  if (entry.snapshot.data !== undefined) publish(entry, { stale: true });
  if (entry.listeners.size > 0) load(entry);
}

/** Test hook: forget every cached resource. */
export function clearResourceCache(): void {
  cache.clear();
}

/**
 * Cached async resource keyed by string (e.g. `worktree:details:wt:/path`). Concurrent
 * consumers of one key share a single fetch; failures surface as `error`, never thrown.
 * Pass key null to stay idle.
 */
export function useKeyedResource<T>(
  key: string | null,
  fetcher: () => Promise<IpcResult<T>>,
): KeyedResource<T> {
  const subscribe = useCallback(
    (onChange: () => void) => {
      if (key === null) return () => undefined;
      const entry = entryFor(key, fetcher);
      entry.listeners.add(onChange);
      return () => {
        entry.listeners.delete(onChange);
      };
    },
    // The fetcher is re-read in the effect below; only the key defines the subscription.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [key],
  );
  const getSnapshot = useCallback(
    (): ResourceSnapshot<unknown> =>
      key === null ? IDLE_SNAPSHOT : (cache.get(key)?.snapshot ?? IDLE_SNAPSHOT),
    [key],
  );
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  // Keep the newest fetcher on the entry so refetches never call a stale closure.
  useEffect(() => {
    if (key === null) return;
    const entry = cache.get(key);
    if (entry) entry.fetcher = fetcher;
  });
  // Runs per key, not per render: a failed fetch is retried on remount or refetch(), not in a loop.
  useEffect(() => {
    if (key === null) return;
    const entry = entryFor(key, fetcher);
    if (needsFetch(entry)) load(entry);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  const refetch = useCallback(() => {
    if (key !== null) invalidateResource(key);
  }, [key]);

  return { ...(snapshot as ResourceSnapshot<T>), refetch };
}
