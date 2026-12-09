import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  createMemoryPortPair,
  createRpcEndpoint,
  fromEventPort,
  fromProcessIpc,
  RpcError,
  type RpcEndpoint,
  type RpcPort,
} from '../port-rpc';

const Ping = z.strictObject({ type: z.literal('ping'), n: z.number() });
const Slow = z.strictObject({ type: z.literal('slow') });
const Req = z.discriminatedUnion('type', [Ping, Slow]);
type Req = z.infer<typeof Req>;
const Res = z.strictObject({ type: z.literal('pong'), n: z.number() });
type Res = z.infer<typeof Res>;
const Evt = z.strictObject({ type: z.literal('note'), text: z.string() });
type Evt = z.infer<typeof Evt>;

type Side = RpcEndpoint<Req, Res, Evt, Req | Res | Evt>;

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function makePair(
  handlerA?: (req: Req, signal: AbortSignal) => Promise<Res> | Res,
  handlerB?: (req: Req, signal: AbortSignal) => Promise<Res> | Res,
) {
  const [portA, portB] = createMemoryPortPair();
  const eventsA: Evt[] = [];
  const eventsB: Evt[] = [];
  const invalidA: string[] = [];
  const invalidB: string[] = [];
  const make = (port: RpcPort, handler: typeof handlerA, events: Evt[], invalid: string[]): Side =>
    createRpcEndpoint<Req, Res, Evt, Req | Res | Evt>({
      port,
      requestSchema: Req,
      responseSchema: Res,
      eventSchema: Evt,
      ...(handler ? { handler: (req, ctx) => handler(req, ctx.signal) } : {}),
      onEvent: (e) => events.push(e),
      onInvalid: (reason) => invalid.push(reason),
    });
  const a = make(portA, handlerA, eventsA, invalidA);
  const b = make(portB, handlerB, eventsB, invalidB);
  return { a, b, portA, portB, eventsA, eventsB, invalidA, invalidB };
}

describe('port-rpc', () => {
  it('correlates requests in both directions', async () => {
    const { a, b } = makePair(
      (req) => ({ type: 'pong', n: req.type === 'ping' ? req.n + 1000 : 0 }),
      (req) => ({ type: 'pong', n: req.type === 'ping' ? req.n + 1 : 0 }),
    );
    const [fromB1, fromB2, fromA] = await Promise.all([
      a.request({ type: 'ping', n: 1 }),
      a.request({ type: 'ping', n: 2 }),
      b.request({ type: 'ping', n: 5 }),
    ]);
    expect(fromB1).toEqual({ type: 'pong', n: 2 });
    expect(fromB2).toEqual({ type: 'pong', n: 3 });
    expect(fromA).toEqual({ type: 'pong', n: 1005 });
    expect(a.pendingCount).toBe(0);
  });

  it('delivers events to the peer listener', async () => {
    const { a, eventsB, eventsA, b } = makePair();
    a.emit({ type: 'note', text: 'hello' });
    b.emit({ type: 'note', text: 'back' });
    await flush();
    expect(eventsB).toEqual([{ type: 'note', text: 'hello' }]);
    expect(eventsA).toEqual([{ type: 'note', text: 'back' }]);
  });

  it('cancel aborts the handler signal and rejects the caller with CANCELLED', async () => {
    let seen: AbortSignal | undefined;
    const handlerAborted = vi.fn();
    const { a } = makePair(undefined, (_req, signal) => {
      seen = signal;
      return new Promise<Res>(() => {
        signal.addEventListener('abort', handlerAborted);
      });
    });
    const controller = new AbortController();
    const call = a.request({ type: 'slow' }, { signal: controller.signal });
    const outcome = call.catch((e: unknown) => e);
    await flush();
    expect(seen?.aborted).toBe(false);
    controller.abort();
    const err = await outcome;
    expect(err).toBeInstanceOf(RpcError);
    expect((err as RpcError).code).toBe('CANCELLED');
    await flush();
    expect(seen?.aborted).toBe(true);
    expect(handlerAborted).toHaveBeenCalledTimes(1);
    expect(a.pendingCount).toBe(0);
  });

  it('rejects an already-aborted request without sending it', async () => {
    const handler = vi.fn();
    const { a } = makePair(undefined, handler);
    const controller = new AbortController();
    controller.abort();
    await expect(a.request({ type: 'slow' }, { signal: controller.signal })).rejects.toMatchObject({
      code: 'CANCELLED',
    });
    await flush();
    expect(handler).not.toHaveBeenCalled();
  });

  it('rejects with TIMEOUT and cancels the handler', async () => {
    vi.useFakeTimers();
    try {
      let seen: AbortSignal | undefined;
      const { a } = makePair(undefined, (_req, signal) => {
        seen = signal;
        return new Promise<Res>(() => undefined);
      });
      const outcome = a.request({ type: 'slow' }, { timeoutMs: 1000 }).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(999);
      expect(seen?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(2);
      expect(await outcome).toMatchObject({ code: 'TIMEOUT', retryable: true });
      await vi.advanceTimersByTimeAsync(1);
      expect(seen?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('propagates handler errors as AppError codes and hides stacks', async () => {
    const { a } = makePair(undefined, (req) => {
      if (req.type === 'slow') throw new RpcError('BUSY', 'try later', true);
      throw new Error('boom');
    });
    await expect(a.request({ type: 'slow' })).rejects.toMatchObject({
      code: 'BUSY',
      message: 'try later',
      retryable: true,
    });
    const err = (await a.request({ type: 'ping', n: 1 }).catch((e: unknown) => e)) as RpcError;
    expect(err.code).toBe('INTERNAL');
    expect(err.message).toBe('boom');
    expect(err.stack ?? '').not.toContain('port-rpc.test');
  });

  it('drops schema-invalid messages and keeps working', async () => {
    const handler = vi.fn((): Res => ({ type: 'pong', n: 1 }));
    const { a, portA, portB, invalidB, eventsB } = makePair(undefined, handler);
    // Raw garbage and bad payloads sent straight over the port.
    portA.postMessage('not an envelope');
    portA.postMessage({ k: 'req', id: 'x', payload: { type: 'nope' } });
    portA.postMessage({ k: 'req', id: 'y', payload: { type: 'ping', n: 'str' } });
    portA.postMessage({ k: 'req', id: 'z', payload: { type: 'ping', n: 1 }, extra: true });
    portA.postMessage({ k: 'evt', payload: { type: 'note', text: 5 } });
    portA.postMessage({ k: 'wat' });
    await flush();
    expect(handler).not.toHaveBeenCalled();
    expect(eventsB).toEqual([]);
    expect(invalidB).toHaveLength(6);
    void portB;
    await expect(a.request({ type: 'ping', n: 1 })).resolves.toEqual({ type: 'pong', n: 1 });
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('drops an invalid response so the caller times out instead of resolving', async () => {
    vi.useFakeTimers();
    try {
      const [portA, portB] = createMemoryPortPair();
      const a = createRpcEndpoint<never, Res, never, Req>({ port: portA, responseSchema: Res });
      // A peer that answers with the wrong shape.
      portB.onMessage((data) => {
        const env = data as { k: string; id: string };
        if (env.k === 'req') portB.postMessage({ k: 'res', id: env.id, payload: { bad: true } });
      });
      const outcome = a
        .request({ type: 'ping', n: 1 }, { timeoutMs: 500 })
        .catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(600);
      expect(await outcome).toMatchObject({ code: 'TIMEOUT' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('answers heartbeats and reports activity', async () => {
    const [portA, portB] = createMemoryPortPair();
    const activity = vi.fn();
    const a = createRpcEndpoint<never, never, never, never>({ port: portA, onActivity: activity });
    createRpcEndpoint<never, never, never, never>({ port: portB });
    await a.heartbeat(1000);
    expect(activity).toHaveBeenCalledTimes(1);
  });

  it('heartbeat rejects with TIMEOUT when the peer is silent', async () => {
    vi.useFakeTimers();
    try {
      const [portA] = createMemoryPortPair();
      const a = createRpcEndpoint<never, never, never, never>({ port: portA });
      const outcome = a.heartbeat(100).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(101);
      expect(await outcome).toMatchObject({ code: 'TIMEOUT' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('close rejects in-flight requests with the given code and aborts handlers', async () => {
    let seen: AbortSignal | undefined;
    const { a, b } = makePair(undefined, (_req, signal) => {
      seen = signal;
      return new Promise<Res>(() => undefined);
    });
    const outcome = a.request({ type: 'slow' }).catch((e: unknown) => e);
    await flush();
    a.close('TIMEOUT', 'child went silent');
    expect(await outcome).toMatchObject({ code: 'TIMEOUT', message: 'child went silent' });
    await expect(a.request({ type: 'slow' })).rejects.toMatchObject({ code: 'CANCELLED' });
    b.close();
    expect(seen?.aborted).toBe(true);
  });

  it('works over event-style ports and process IPC adapters', async () => {
    type Listener = (event: { data: unknown }) => void;
    const mkEventPort = () => {
      const listeners = new Set<Listener>();
      const started = vi.fn();
      return {
        listeners,
        started,
        port: {
          postMessage: vi.fn(),
          on: (_e: 'message', l: Listener) => listeners.add(l),
          removeListener: (_e: 'message', l: Listener) => listeners.delete(l),
          start: started,
        },
      };
    };
    const ev = mkEventPort();
    const rpcPort = fromEventPort(ev.port);
    const got: unknown[] = [];
    const off = rpcPort.onMessage((d) => got.push(d));
    expect(ev.started).toHaveBeenCalled();
    for (const l of ev.listeners) l({ data: 'x' });
    expect(got).toEqual(['x']);
    off();
    expect(ev.listeners.size).toBe(0);

    const ipcListeners = new Set<(m: unknown) => void>();
    const send = vi.fn();
    const ipc = fromProcessIpc({
      send,
      on: (_e, l) => ipcListeners.add(l),
      off: (_e, l) => ipcListeners.delete(l),
    });
    ipc.postMessage({ a: 1 });
    expect(send).toHaveBeenCalledWith({ a: 1 });
    const seen: unknown[] = [];
    const unsubscribe = ipc.onMessage((m) => seen.push(m));
    for (const l of ipcListeners) l('hi');
    expect(seen).toEqual(['hi']);
    unsubscribe();
    expect(ipcListeners.size).toBe(0);
    expect(() => fromProcessIpc({ on: () => undefined }).postMessage(1)).toThrow();
  });

  it('imports nothing from electron', () => {
    const source = readFileSync(new URL('../port-rpc.ts', import.meta.url), 'utf8');
    const imports = [...source.matchAll(/^\s*import[^;]*?from\s+['"]([^'"]+)['"]/gms)].map(
      (m) => m[1],
    );
    expect(imports.length).toBeGreaterThan(0);
    expect(imports.some((spec) => spec === 'electron' || spec?.startsWith('electron/'))).toBe(
      false,
    );
  });
});
