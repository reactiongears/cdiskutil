// UtilityHost: owns one Electron utility process and the port-rpc endpoint to it.
//
// Forks the entry, transfers one end of a MessageChannelMain, pings every 5 s and, when the
// child has been silent for 15 s, kills it, rejects every in-flight request with TIMEOUT and
// forks a fresh one. A child that exits on its own is reported through onCrash and restarted
// by the next request. Nothing a child does can throw into main: every listener is guarded.
//
// Electron is reached only through the injected UtilityHostDeps (see createElectronUtilityDeps),
// so this file stays testable with fake children and an in-memory port pair.
import {
  createRpcEndpoint,
  fromEventPort,
  RpcError,
  type EventPortLike,
  type RequestHandler,
  type RequestOptions,
  type RpcEndpoint,
  type RpcPort,
} from '@node/rpc/port-rpc';
import type { z } from 'zod';

export const PING_INTERVAL_MS = 5_000;
export const SILENCE_LIMIT_MS = 15_000;

/** The part of Electron's UtilityProcess the host uses. */
export interface UtilityChildLike {
  postMessage(message: unknown, transfer?: unknown[]): void;
  kill(): unknown;
  /** Registers an exit listener (code is null when unknown). */
  onExit(listener: (code: number | null) => void): void;
}

export interface HostChannel {
  /** The host's end, already adapted for port-rpc. */
  port1: RpcPort;
  /** The child's end; transferred with the first message. */
  port2: unknown;
}

export interface UtilityHostDeps {
  fork(entryPath: string, options: { serviceName: string }): UtilityChildLike;
  createChannel(): HostChannel;
}

/** Binds the host to real Electron objects: pass `utilityProcess` and `MessageChannelMain`. */
export function createElectronUtilityDeps(electron: {
  utilityProcess: {
    fork(
      modulePath: string,
      args?: string[],
      options?: { serviceName?: string },
    ): {
      postMessage(message: unknown, transfer?: never[]): void;
      kill(): boolean;
      on(event: 'exit', listener: (code: number) => void): unknown;
    };
  };
  MessageChannelMain: new () => { port1: EventPortLike; port2: unknown };
}): UtilityHostDeps {
  return {
    fork(entryPath, options) {
      const child = electron.utilityProcess.fork(entryPath, [], {
        serviceName: options.serviceName,
      });
      return {
        postMessage: (message, transfer) => child.postMessage(message, transfer as never[]),
        kill: () => child.kill(),
        onExit: (listener) => child.on('exit', (code) => listener(code)),
      };
    },
    createChannel() {
      const channel = new electron.MessageChannelMain();
      return { port1: fromEventPort(channel.port1), port2: channel.port2 };
    },
  };
}

export type CrashReason = 'silent' | 'exit' | 'spawn_failed';

export interface CrashInfo {
  name: string;
  reason: CrashReason;
  /** Exit code when the child exited by itself. */
  exitCode: number | null;
  /** True when a replacement was started right away (silence); exits restart on demand. */
  respawned: boolean;
}

/** Answers a request the child sends to main (chat tool calls). */
export type ChildRequestHandler<InReq> = (
  payload: InReq,
  ctx: { signal: AbortSignal },
) => Promise<unknown> | unknown;

export interface UtilityHostOptions<InRes, InEvt, InReq = never> {
  /** Shown to Electron as the service name and in crash reports. */
  name: string;
  /** Path from src/main/utility/entries.ts. */
  entryPath: string;
  deps: UtilityHostDeps;
  responseSchema: z.ZodType<InRes>;
  eventSchema: z.ZodType<InEvt>;
  /** Validates requests the child sends to main; they are dropped when absent. */
  childRequestSchema?: z.ZodType<InReq>;
  pingIntervalMs?: number;
  silenceLimitMs?: number;
  /** Timeout for requests that do not pass their own; none when absent. */
  requestTimeoutMs?: number;
}

interface Running<InRes, InEvt, Out, InReq> {
  child: UtilityChildLike;
  endpoint: RpcEndpoint<InReq, InRes, InEvt, Out>;
  lastSeen: number;
}

export class UtilityHost<InRes, InEvt, Out, InReq = never> {
  private readonly opts: UtilityHostOptions<InRes, InEvt, InReq>;
  private readonly pingMs: number;
  private readonly silenceMs: number;
  private readonly crashListeners = new Set<(info: CrashInfo) => void>();
  private readonly eventListeners = new Set<(event: InEvt) => void>();
  private childRequestHandler: ChildRequestHandler<InReq> | null = null;
  private current: Running<InRes, InEvt, Out, InReq> | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private started = false;
  private stopped = false;
  private spawnCount = 0;

  constructor(opts: UtilityHostOptions<InRes, InEvt, InReq>) {
    this.opts = opts;
    this.pingMs = opts.pingIntervalMs ?? PING_INTERVAL_MS;
    this.silenceMs = opts.silenceLimitMs ?? SILENCE_LIMIT_MS;
  }

  /** How many child processes this host has forked so far (1 = no respawn yet). */
  get spawns(): number {
    return this.spawnCount;
  }

  get running(): boolean {
    return this.current !== null;
  }

  onCrash(listener: (info: CrashInfo) => void): () => void {
    this.crashListeners.add(listener);
    return () => this.crashListeners.delete(listener);
  }

  onEvent(listener: (event: InEvt) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  /** Forks the child and starts the watchdog. Never throws. */
  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;
    this.spawn();
    this.timer = setInterval(() => this.watchdog(), this.pingMs);
    this.timer.unref?.();
  }

  /** Sets the handler for requests the child sends to main; the last one set wins. */
  setRequestHandler(handler: ChildRequestHandler<InReq> | null): void {
    this.childRequestHandler = handler;
  }

  /** Sends a request to the child, forking it first when it is not running. */
  request(payload: Out, options: RequestOptions = {}): Promise<InRes> {
    if (this.stopped) return Promise.reject(new RpcError('CANCELLED', 'host is stopped'));
    if (!this.started) this.start();
    if (this.current === null) this.spawn();
    const running = this.current;
    if (running === null) {
      return Promise.reject(
        new RpcError('INTERNAL', `${this.opts.name} could not be started`, true),
      );
    }
    return running.endpoint.request(payload, {
      ...(this.opts.requestTimeoutMs === undefined
        ? {}
        : { timeoutMs: this.opts.requestTimeoutMs }),
      ...options,
    });
  }

  /** Stops the watchdog and the child; in-flight requests reject with CANCELLED. */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    this.teardown('CANCELLED', 'host stopped');
  }

  // -------------------------------------------------------------------------------------

  private spawn(): void {
    const { name, entryPath, deps } = this.opts;
    let forked: UtilityChildLike | null = null;
    try {
      const child = deps.fork(entryPath, { serviceName: name });
      forked = child;
      const channel = deps.createChannel();
      const endpoint: RpcEndpoint<InReq, InRes, InEvt, Out> = createRpcEndpoint<
        InReq,
        InRes,
        InEvt,
        Out
      >({
        port: channel.port1,
        responseSchema: this.opts.responseSchema,
        eventSchema: this.opts.eventSchema,
        ...(this.opts.childRequestSchema === undefined
          ? {}
          : {
              requestSchema: this.opts.childRequestSchema,
              handler: this.answerChild as unknown as RequestHandler<InReq, Out>,
            }),
        onEvent: (event) => this.dispatchEvent(event),
        onActivity: () => {
          if (this.current?.endpoint === endpoint) this.current.lastSeen = Date.now();
        },
        idPrefix: `${name}-`,
      });
      const running: Running<InRes, InEvt, Out, InReq> = { child, endpoint, lastSeen: Date.now() };
      this.current = running;
      this.spawnCount += 1;
      child.onExit((code) => this.onChildExit(running, code));
      child.postMessage({ type: 'port' }, [channel.port2]);
    } catch {
      this.teardown('INTERNAL', 'spawn failed');
      try {
        forked?.kill();
      } catch {
        // Already dead.
      }
      this.notifyCrash({ reason: 'spawn_failed', exitCode: null, respawned: false });
    }
  }

  private readonly answerChild = async (
    payload: InReq,
    ctx: { signal: AbortSignal },
  ): Promise<unknown> => {
    const handler = this.childRequestHandler;
    if (handler === null) throw new RpcError('INTERNAL', 'no handler for this request');
    return handler(payload, ctx);
  };

  private watchdog(): void {
    const running = this.current;
    if (running === null || this.stopped) return;
    if (Date.now() - running.lastSeen >= this.silenceMs) {
      this.teardown('TIMEOUT', `${this.opts.name} stopped responding`);
      this.spawn();
      this.notifyCrash({ reason: 'silent', exitCode: null, respawned: this.current !== null });
      return;
    }
    // A missing answer is judged by lastSeen, not by this promise.
    running.endpoint.heartbeat(this.pingMs).catch(() => undefined);
  }

  private onChildExit(exited: Running<InRes, InEvt, Out, InReq>, code: number | null): void {
    if (this.current !== exited) return; // already replaced or stopped by us
    this.teardown('INTERNAL', `${this.opts.name} exited`);
    this.notifyCrash({ reason: 'exit', exitCode: code, respawned: false });
  }

  /** Closes the endpoint with `code` (rejecting in-flight requests) and kills the child. */
  private teardown(code: 'TIMEOUT' | 'INTERNAL' | 'CANCELLED', message: string): void {
    const running = this.current;
    this.current = null;
    if (running === null) return;
    try {
      running.endpoint.close(code, message);
    } catch {
      // Closing must never throw into main.
    }
    try {
      running.child.kill();
    } catch {
      // Already dead.
    }
  }

  private dispatchEvent(event: InEvt): void {
    for (const listener of [...this.eventListeners]) {
      try {
        listener(event);
      } catch {
        // A throwing listener must not break the channel.
      }
    }
  }

  private notifyCrash(info: Omit<CrashInfo, 'name'>): void {
    const full: CrashInfo = { name: this.opts.name, ...info };
    for (const listener of [...this.crashListeners]) {
      try {
        listener(full);
      } catch {
        // See above.
      }
    }
  }
}

export function createUtilityHost<InRes, InEvt, Out, InReq = never>(
  opts: UtilityHostOptions<InRes, InEvt, InReq>,
): UtilityHost<InRes, InEvt, Out, InReq> {
  return new UtilityHost<InRes, InEvt, Out, InReq>(opts);
}
