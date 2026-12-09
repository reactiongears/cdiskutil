// Electron-free request/event/heartbeat RPC over a minimal port (spec 5.7).
//
// The same endpoint runs over MessagePortMain, an Electron utility process's parentPort, Node
// process IPC and the in-memory pair used by tests: all it needs is postMessage plus a way to
// listen for messages. Both sides may send requests; a request carries an id, can be cancelled
// (the handler gets an AbortSignal) and rejects with TIMEOUT when no answer arrives in time.
// Every incoming message is validated: first the envelope, then the payload against the
// protocol schema the endpoint was given. Anything invalid is dropped, never thrown.
//
// This module must not import electron (the boundary test and the utility process depend on it).
import { AppErrorSchema, type AppError, type ErrorCode } from '@shared/contracts';
import { z } from 'zod';

// ---------------------------------------------------------------------------------------
// Port interface and adapters

export interface RpcPort {
  postMessage(message: unknown): void;
  /** Subscribes to incoming message data; returns an unsubscribe function. */
  onMessage(listener: (data: unknown) => void): () => void;
  /** Releases the underlying channel when the endpoint is closed. */
  close?(): void;
}

/** MessagePortMain and Electron's parentPort: `port.on('message', (event) => event.data)`. */
export interface EventPortLike {
  postMessage(message: unknown): void;
  on(event: 'message', listener: (event: { data: unknown }) => void): unknown;
  removeListener?(event: 'message', listener: (event: { data: unknown }) => void): unknown;
  /** MessagePortMain queues messages until start() is called. */
  start?(): void;
  close?(): void;
}

export function fromEventPort(port: EventPortLike, opts: { closeOnClose?: boolean } = {}): RpcPort {
  return {
    postMessage: (message) => port.postMessage(message),
    onMessage(listener) {
      const wrapped = (event: { data: unknown }): void => listener(event.data);
      port.on('message', wrapped);
      port.start?.();
      return () => {
        port.removeListener?.('message', wrapped);
      };
    },
    close: opts.closeOnClose === false ? undefined : () => port.close?.(),
  };
}

/** Node child/parent IPC: `process.send(message)` and `process.on('message', (message) => ...)`. */
export interface ProcessIpcLike {
  send?(message: unknown): unknown;
  on(event: 'message', listener: (message: unknown) => void): unknown;
  off?(event: 'message', listener: (message: unknown) => void): unknown;
}

export function fromProcessIpc(proc: ProcessIpcLike): RpcPort {
  return {
    postMessage(message) {
      if (typeof proc.send !== 'function') throw new Error('process IPC channel is not available');
      proc.send(message);
    },
    onMessage(listener) {
      proc.on('message', listener);
      return () => {
        proc.off?.('message', listener);
      };
    },
  };
}

/**
 * Two connected in-memory ports. Messages are structured-cloned (like a real channel) and
 * delivered asynchronously.
 */
export function createMemoryPortPair(): [RpcPort, RpcPort] {
  const listeners: [Set<(data: unknown) => void>, Set<(data: unknown) => void>] = [
    new Set(),
    new Set(),
  ];
  const make = (self: 0 | 1): RpcPort => {
    const peer = self === 0 ? 1 : 0;
    return {
      postMessage(message) {
        const copy = structuredClone(message);
        queueMicrotask(() => {
          for (const listener of [...listeners[peer]]) listener(copy);
        });
      },
      onMessage(listener) {
        listeners[self].add(listener);
        return () => {
          listeners[self].delete(listener);
        };
      },
      close() {
        listeners[self].clear();
      },
    };
  };
  return [make(0), make(1)];
}

// ---------------------------------------------------------------------------------------
// Errors

/** An error that carries a contract ErrorCode across the port. */
export class RpcError extends Error {
  readonly code: ErrorCode;
  readonly retryable: boolean | undefined;
  constructor(code: ErrorCode, message?: string, retryable?: boolean) {
    super(message ?? code);
    this.name = 'RpcError';
    this.code = code;
    this.retryable = retryable;
  }
  toAppError(): AppError {
    return {
      code: this.code,
      message: this.message.slice(0, 1000),
      ...(this.retryable === undefined ? {} : { retryable: this.retryable }),
    };
  }
}

function isAbortError(err: unknown): boolean {
  return (err as { name?: unknown } | null)?.name === 'AbortError';
}

function toAppError(err: unknown): AppError {
  if (err instanceof RpcError) return err.toAppError();
  if (isAbortError(err)) return { code: 'CANCELLED', message: 'cancelled' };
  const message = err instanceof Error ? err.message : String(err);
  return { code: 'INTERNAL', message: message.slice(0, 500) };
}

// ---------------------------------------------------------------------------------------
// Envelope

const Id = z.string().min(1).max(128);

const EnvelopeSchema = z.discriminatedUnion('k', [
  z.strictObject({ k: z.literal('req'), id: Id, payload: z.unknown() }),
  z.strictObject({ k: z.literal('res'), id: Id, payload: z.unknown() }),
  z.strictObject({ k: z.literal('err'), id: Id, error: AppErrorSchema }),
  z.strictObject({ k: z.literal('cancel'), id: Id }),
  z.strictObject({ k: z.literal('evt'), payload: z.unknown() }),
  z.strictObject({ k: z.literal('hb'), nonce: Id, reply: z.boolean() }),
]);
type Envelope = z.infer<typeof EnvelopeSchema>;

// ---------------------------------------------------------------------------------------
// Endpoint

export interface RequestContext<Out> {
  /** Request id chosen by the caller. */
  id: string;
  /** Aborted when the caller cancels or times out, or the endpoint closes. */
  signal: AbortSignal;
  /** Pushes an event to the caller's peer (not tied to this request). */
  emit(payload: Out): void;
}

export type RequestHandler<InReq, Out> = (
  payload: InReq,
  ctx: RequestContext<Out>,
) => Promise<Out> | Out;

export interface RpcEndpointOptions<InReq, InRes, InEvt, Out> {
  port: RpcPort;
  /** Validates incoming request payloads. Requests are dropped when absent. */
  requestSchema?: z.ZodType<InReq>;
  /** Validates incoming response payloads. */
  responseSchema?: z.ZodType<InRes>;
  /** Validates incoming event payloads. */
  eventSchema?: z.ZodType<InEvt>;
  handler?: RequestHandler<InReq, Out>;
  onEvent?: (event: InEvt) => void;
  /** Called for every valid incoming envelope (a sign of life for the watchdog). */
  onActivity?: () => void;
  /** Called with a short reason for every dropped message. */
  onInvalid?: (reason: string) => void;
  /** Timeout for requests that do not pass their own; none when absent. */
  defaultTimeoutMs?: number;
  /** Prefix of generated request ids; use different prefixes on the two sides when debugging. */
  idPrefix?: string;
}

export interface RequestOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

interface Pending {
  resolve(value: unknown): void;
  reject(err: Error): void;
  cleanup(): void;
}

export class RpcEndpoint<InReq, InRes, InEvt, Out> {
  private readonly port: RpcPort;
  private readonly opts: RpcEndpointOptions<InReq, InRes, InEvt, Out>;
  private readonly pending = new Map<string, Pending>();
  private readonly heartbeats = new Map<string, Pending>();
  private readonly running = new Map<string, AbortController>();
  private readonly unsubscribe: () => void;
  private seq = 0;
  private closed = false;

  constructor(opts: RpcEndpointOptions<InReq, InRes, InEvt, Out>) {
    this.opts = opts;
    this.port = opts.port;
    this.unsubscribe = this.port.onMessage((data) => this.receive(data));
  }

  get isClosed(): boolean {
    return this.closed;
  }

  get pendingCount(): number {
    return this.pending.size;
  }

  /** Sends a request and resolves with the validated response payload. */
  request(payload: Out, options: RequestOptions = {}): Promise<InRes> {
    if (this.closed) return Promise.reject(new RpcError('CANCELLED', 'endpoint is closed'));
    const { signal } = options;
    if (signal?.aborted) return Promise.reject(new RpcError('CANCELLED', 'request was cancelled'));

    const id = `${this.opts.idPrefix ?? 'r'}${++this.seq}`;
    const timeoutMs = options.timeoutMs ?? this.opts.defaultTimeoutMs;

    return new Promise<InRes>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const onAbort = (): void => {
        if (this.settle(id)) {
          this.send({ k: 'cancel', id });
          reject(new RpcError('CANCELLED', 'request was cancelled'));
        }
      };
      const cleanup = (): void => {
        if (timer !== undefined) clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      };
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, cleanup });
      signal?.addEventListener('abort', onAbort, { once: true });
      if (timeoutMs !== undefined) {
        timer = setTimeout(() => {
          if (this.settle(id)) {
            this.send({ k: 'cancel', id });
            reject(new RpcError('TIMEOUT', `no response within ${timeoutMs} ms`, true));
          }
        }, timeoutMs);
        timer.unref?.();
      }
      if (!this.send({ k: 'req', id, payload })) {
        if (this.settle(id)) reject(new RpcError('INTERNAL', 'could not post the request'));
      }
    });
  }

  /** Fire-and-forget event to the peer. */
  emit(payload: Out): void {
    this.send({ k: 'evt', payload });
  }

  /** Round trip of a heartbeat; rejects with TIMEOUT when the peer does not answer. */
  heartbeat(timeoutMs: number): Promise<void> {
    if (this.closed) return Promise.reject(new RpcError('CANCELLED', 'endpoint is closed'));
    const nonce = `${this.opts.idPrefix ?? 'r'}hb${++this.seq}`;
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.heartbeats.delete(nonce)) {
          reject(new RpcError('TIMEOUT', 'heartbeat not answered', true));
        }
      }, timeoutMs);
      timer.unref?.();
      this.heartbeats.set(nonce, {
        resolve: () => resolve(),
        reject,
        cleanup: () => clearTimeout(timer),
      });
      if (!this.send({ k: 'hb', nonce, reply: false })) {
        this.heartbeats.get(nonce)?.cleanup();
        this.heartbeats.delete(nonce);
        reject(new RpcError('INTERNAL', 'could not post the heartbeat'));
      }
    });
  }

  /**
   * Stops the endpoint: aborts running handlers and rejects every in-flight request and
   * heartbeat with `code`. Idempotent.
   */
  close(code: ErrorCode = 'CANCELLED', message = 'endpoint closed'): void {
    if (this.closed) return;
    this.closed = true;
    this.unsubscribe();
    for (const controller of this.running.values()) controller.abort();
    this.running.clear();
    const error = (): RpcError =>
      new RpcError(code, message, code === 'TIMEOUT' ? true : undefined);
    for (const [id, entry] of [...this.pending]) {
      this.pending.delete(id);
      entry.cleanup();
      entry.reject(error());
    }
    for (const [nonce, entry] of [...this.heartbeats]) {
      this.heartbeats.delete(nonce);
      entry.cleanup();
      entry.reject(error());
    }
    try {
      this.port.close?.();
    } catch {
      // The channel is already gone.
    }
  }

  // -------------------------------------------------------------------------------------

  private send(envelope: Envelope): boolean {
    if (this.closed) return false;
    try {
      this.port.postMessage(envelope);
      return true;
    } catch {
      return false;
    }
  }

  /** Removes a pending request; true when it was still pending. */
  private settle(id: string): boolean {
    const entry = this.pending.get(id);
    if (!entry) return false;
    this.pending.delete(id);
    entry.cleanup();
    return true;
  }

  private invalid(reason: string): void {
    this.opts.onInvalid?.(reason);
  }

  private receive(data: unknown): void {
    if (this.closed) return;
    const envelope = EnvelopeSchema.safeParse(data);
    if (!envelope.success) {
      this.invalid('malformed envelope');
      return;
    }
    this.opts.onActivity?.();
    const msg = envelope.data;
    switch (msg.k) {
      case 'hb':
        this.onHeartbeat(msg.nonce, msg.reply);
        return;
      case 'cancel':
        this.running.get(msg.id)?.abort();
        return;
      case 'evt':
        this.onEvent(msg.payload);
        return;
      case 'res':
        this.onResponse(msg.id, msg.payload);
        return;
      case 'err': {
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.settle(msg.id);
        entry.reject(new RpcError(msg.error.code, msg.error.message, msg.error.retryable));
        return;
      }
      case 'req':
        this.onRequest(msg.id, msg.payload);
        return;
    }
  }

  private onHeartbeat(nonce: string, reply: boolean): void {
    if (!reply) {
      this.send({ k: 'hb', nonce, reply: true });
      return;
    }
    const entry = this.heartbeats.get(nonce);
    if (!entry) return;
    this.heartbeats.delete(nonce);
    entry.cleanup();
    entry.resolve(undefined);
  }

  private onEvent(payload: unknown): void {
    const schema = this.opts.eventSchema;
    if (!schema || !this.opts.onEvent) {
      this.invalid('event not expected');
      return;
    }
    const parsed = schema.safeParse(payload);
    if (!parsed.success) {
      this.invalid('invalid event payload');
      return;
    }
    try {
      this.opts.onEvent(parsed.data);
    } catch {
      // A throwing listener must not break the channel.
    }
  }

  private onResponse(id: string, payload: unknown): void {
    const entry = this.pending.get(id);
    if (!entry) return;
    const schema = this.opts.responseSchema;
    const parsed = schema?.safeParse(payload);
    if (!parsed?.success) {
      this.invalid('invalid response payload');
      return;
    }
    this.settle(id);
    entry.resolve(parsed.data);
  }

  private onRequest(id: string, payload: unknown): void {
    const { handler, requestSchema } = this.opts;
    if (!handler || !requestSchema) {
      this.invalid('request not expected');
      return;
    }
    const parsed = requestSchema.safeParse(payload);
    if (!parsed.success) {
      this.invalid('invalid request payload');
      return;
    }
    if (this.running.has(id)) {
      this.invalid('duplicate request id');
      return;
    }
    const controller = new AbortController();
    this.running.set(id, controller);
    const ctx: RequestContext<Out> = {
      id,
      signal: controller.signal,
      emit: (event) => this.emit(event),
    };
    void (async () => {
      try {
        const result = await handler(parsed.data, ctx);
        // A cancelled caller has already been rejected; do not answer.
        if (!controller.signal.aborted) this.send({ k: 'res', id, payload: result });
      } catch (err) {
        if (controller.signal.aborted) return;
        this.send({ k: 'err', id, error: toAppError(err) });
      } finally {
        this.running.delete(id);
      }
    })();
  }
}

export function createRpcEndpoint<InReq = never, InRes = never, InEvt = never, Out = unknown>(
  opts: RpcEndpointOptions<InReq, InRes, InEvt, Out>,
): RpcEndpoint<InReq, InRes, InEvt, Out> {
  return new RpcEndpoint(opts);
}
