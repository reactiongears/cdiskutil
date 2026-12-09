import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IpcResult } from '@shared/contracts';
import { clearResourceCache, invalidateResource, useKeyedResource } from '../use-keyed-resource';

beforeEach(() => {
  clearResourceCache();
});

function deferred<T>() {
  let resolve!: (value: IpcResult<T>) => void;
  const promise = new Promise<IpcResult<T>>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
const ok = <T>(value: T): IpcResult<T> => ({ ok: true, value });

describe('useKeyedResource', () => {
  it('goes loading then ready', async () => {
    const gate = deferred<string>();
    const { result } = renderHook(() => useKeyedResource('k', () => gate.promise));
    expect(result.current.status).toBe('loading');
    await act(async () => {
      gate.resolve(ok('v'));
      await gate.promise;
    });
    expect(result.current).toMatchObject({ status: 'ready', data: 'v', stale: false });
  });

  it('dedupes concurrent fetches per key across consumers', async () => {
    const gate = deferred<string>();
    const fetcher = vi.fn(() => gate.promise);
    const a = renderHook(() => useKeyedResource('same', fetcher));
    const b = renderHook(() => useKeyedResource('same', fetcher));
    const other = renderHook(() => useKeyedResource('other', () => Promise.resolve(ok('o'))));
    await act(async () => {
      gate.resolve(ok('shared'));
      await gate.promise;
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(a.result.current.data).toBe('shared');
    expect(b.result.current.data).toBe('shared');
    await waitFor(() => {
      expect(other.result.current.data).toBe('o');
    });
  });

  it('serves cached data to a later mount without refetching', async () => {
    const fetcher = vi.fn(() => Promise.resolve(ok('v')));
    const first = renderHook(() => useKeyedResource('cached', fetcher));
    await waitFor(() => {
      expect(first.result.current.status).toBe('ready');
    });
    first.unmount();
    const second = renderHook(() => useKeyedResource('cached', fetcher));
    expect(second.result.current).toMatchObject({ status: 'ready', data: 'v' });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('exposes an IPC failure as error state without throwing', async () => {
    const { result } = renderHook(() =>
      useKeyedResource<string>('fail', () =>
        Promise.resolve({ ok: false, error: { code: 'NOT_FOUND', message: 'gone' } }),
      ),
    );
    await waitFor(() => {
      expect(result.current.status).toBe('error');
    });
    expect(result.current.error).toEqual({ code: 'NOT_FOUND', message: 'gone' });
    expect(result.current.data).toBeUndefined();
  });

  it('exposes a thrown or rejected fetcher as an INTERNAL error', async () => {
    const rejected = renderHook(() =>
      useKeyedResource<string>('reject', () => Promise.reject(new Error('network down'))),
    );
    const thrown = renderHook(() =>
      useKeyedResource<string>('throw', () => {
        throw new Error('sync boom');
      }),
    );
    await waitFor(() => {
      expect(rejected.result.current.status).toBe('error');
    });
    expect(rejected.result.current.error).toEqual({ code: 'INTERNAL', message: 'network down' });
    expect(thrown.result.current.error).toEqual({ code: 'INTERNAL', message: 'sync boom' });
  });

  it('keeps data while refetching and marks it stale', async () => {
    let n = 0;
    const gates = [deferred<string>(), deferred<string>()];
    const fetcher = vi.fn(() => gates[n++]!.promise);
    const { result } = renderHook(() => useKeyedResource('refetch', fetcher));
    await act(async () => {
      gates[0]!.resolve(ok('one'));
      await gates[0]!.promise;
    });
    act(() => {
      result.current.refetch();
    });
    expect(result.current).toMatchObject({ status: 'ready', data: 'one', stale: true });
    await act(async () => {
      gates[1]!.resolve(ok('two'));
      await gates[1]!.promise;
    });
    expect(result.current).toMatchObject({ data: 'two', stale: false });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('keeps last good data when a refetch fails', async () => {
    let n = 0;
    const fetcher = vi.fn(() =>
      Promise.resolve<IpcResult<string>>(
        n++ === 0 ? ok('good') : { ok: false, error: { code: 'TIMEOUT', message: 'slow' } },
      ),
    );
    const { result } = renderHook(() => useKeyedResource('keep', fetcher));
    await waitFor(() => {
      expect(result.current.status).toBe('ready');
    });
    act(() => {
      invalidateResource('keep');
    });
    await waitFor(() => {
      expect(result.current.status).toBe('error');
    });
    expect(result.current.data).toBe('good');
    expect(result.current.error?.code).toBe('TIMEOUT');
  });

  it('stays idle for a null key', () => {
    const fetcher = vi.fn(() => Promise.resolve(ok('x')));
    const { result } = renderHook(() => useKeyedResource(null, fetcher));
    expect(result.current.data).toBeUndefined();
    expect(fetcher).not.toHaveBeenCalled();
  });
});
