import type { IpcMain, IpcMainInvokeEvent } from 'electron';
import {
  IPC_EVENTS,
  IPC_INVOKE,
  type AppError,
  type ErrorCode,
  type EventChannel,
  type EventPayload,
  type InvokeArgs,
  type InvokeChannel,
  type InvokeResult,
  type IpcFailure,
  type IpcResult,
} from '@shared/contracts';

// The only door from the renderer into main (spec 5.1). Every invoke is checked for:
//   1. a live sender frame that is the main frame of the main window's webContents,
//   2. a frame URL whose protocol + host exactly equal the renderer origin
//      (new URL().origin is 'null' for custom schemes, so it is never used; opaque URLs such as
//      file:, data: and about: have an empty host and always fail),
//   3. args that strict-parse against the contract schema.
// Failures and thrown errors become taxonomy errors without stacks. Args, results and zod issue
// values are never logged.

/** Throw this from a handler to return a specific taxonomy code; its message crosses to the renderer. */
export class IpcError extends Error {
  readonly code: ErrorCode;
  readonly retryable: boolean | undefined;
  constructor(code: ErrorCode, message: string, retryable?: boolean) {
    super(message);
    this.name = 'IpcError';
    this.code = code;
    this.retryable = retryable;
  }
}

export interface RendererOrigin {
  protocol: string;
  host: string;
}

/** The subset of webContents the gateway needs (fakeable in tests). */
export interface GatewayWebContents {
  readonly id: number;
  isDestroyed(): boolean;
  getURL(): string;
  send(channel: string, payload: unknown): void;
}

export interface GatewayLogger {
  warn(message: string, meta?: Record<string, unknown>): void;
}

export interface GatewayDeps {
  ipcMain: Pick<IpcMain, 'handle' | 'removeHandler'>;
  /** The main window's webContents, or null when there is no window. */
  getMainWebContents: () => GatewayWebContents | null;
  /** URL the main window loads (app://bundle/index.html, or the dev server in dev). */
  rendererUrl: string;
  /** Parse handler results and emitted events through their schemas (true when !app.isPackaged). */
  validateOutputs: boolean;
  logger?: GatewayLogger;
}

export type InvokeHandler<C extends InvokeChannel> = (
  args: InvokeArgs<C>,
) => InvokeResult<C> | Promise<InvokeResult<C>>;

type SenderFrame = Pick<
  NonNullable<IpcMainInvokeEvent['senderFrame']>,
  'url' | 'parent' | 'processId' | 'routingId'
>;
type MainFrame = Pick<IpcMainInvokeEvent['sender']['mainFrame'], 'processId' | 'routingId'>;

/** The parts of IpcMainInvokeEvent the gateway reads. */
export interface GatewayInvokeEvent {
  senderFrame: SenderFrame | null;
  sender: { id: number; mainFrame: MainFrame };
}

export function parseRendererOrigin(rendererUrl: string): RendererOrigin {
  const url = new URL(rendererUrl);
  if (url.host === '') throw new Error('renderer URL has no host');
  return { protocol: url.protocol, host: url.host };
}

/** Exact protocol + host equality; no credentials; empty host (opaque origin) never matches. */
export function isAllowedSenderUrl(raw: string, origin: RendererOrigin): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  return (
    url.host !== '' &&
    url.protocol === origin.protocol &&
    url.host === origin.host &&
    url.username === '' &&
    url.password === ''
  );
}

function failure(code: ErrorCode, message: string, retryable?: boolean): IpcFailure {
  const error: AppError = { code, message: message.slice(0, 1000) };
  if (retryable !== undefined) error.retryable = retryable;
  return { ok: false, error };
}

/** zod issue codes and paths only: never `received`, `input` or messages that may echo values. */
function issueSummary(issues: readonly { code: string; path: readonly PropertyKey[] }[]) {
  return issues.slice(0, 10).map((issue) => ({ code: issue.code, depth: issue.path.length }));
}

export function createIpcGateway(deps: GatewayDeps) {
  const origin = parseRendererOrigin(deps.rendererUrl);
  const logger: GatewayLogger = deps.logger ?? {
    warn: (message, meta) => console.warn(`[ipc] ${message}`, meta ?? ''),
  };

  function isAuthorized(event: GatewayInvokeEvent): boolean {
    const frame = event.senderFrame;
    if (!frame) return false;
    const main = deps.getMainWebContents();
    if (!main || main.isDestroyed() || event.sender.id !== main.id) return false;
    const mainFrame = event.sender.mainFrame;
    if (
      frame.parent !== null ||
      frame.processId !== mainFrame.processId ||
      frame.routingId !== mainFrame.routingId
    ) {
      return false;
    }
    return isAllowedSenderUrl(frame.url, origin);
  }

  /** Runs one invoke through the checks. Exported via the gateway for tests. */
  async function dispatch<C extends InvokeChannel>(
    channel: C,
    handler: InvokeHandler<C>,
    event: GatewayInvokeEvent,
    rawArgs: readonly unknown[],
  ): Promise<IpcResult<InvokeResult<C>>> {
    if (!isAuthorized(event)) {
      logger.warn('rejected sender', { channel });
      return failure('UNAUTHORIZED_SENDER', 'Sender is not the app window');
    }
    const spec = IPC_INVOKE[channel];
    if (rawArgs.length > 1) {
      logger.warn('validation failed', { channel, reason: 'too many arguments' });
      return failure('VALIDATION_FAILED', `Invalid arguments for ${channel}`);
    }
    const parsedArgs = spec.args.safeParse(rawArgs[0]);
    if (!parsedArgs.success) {
      logger.warn('validation failed', { channel, issues: issueSummary(parsedArgs.error.issues) });
      return failure('VALIDATION_FAILED', `Invalid arguments for ${channel}`);
    }

    let value: unknown;
    try {
      value = await handler(parsedArgs.data as InvokeArgs<C>);
    } catch (err) {
      if (err instanceof IpcError) {
        logger.warn('handler error', { channel, code: err.code });
        return failure(err.code, err.message, err.retryable);
      }
      logger.warn('handler threw', {
        channel,
        error: err instanceof Error ? err.name : typeof err,
      });
      return failure('INTERNAL', 'Internal error');
    }

    if (deps.validateOutputs) {
      const parsedResult = spec.result.safeParse(value);
      if (!parsedResult.success) {
        logger.warn('result failed its schema', {
          channel,
          issues: issueSummary(parsedResult.error.issues),
        });
        return failure('INTERNAL', 'Internal error');
      }
      value = parsedResult.data;
    }
    return { ok: true, value: value as InvokeResult<C> };
  }

  function registerHandler<C extends InvokeChannel>(channel: C, handler: InvokeHandler<C>): void {
    if (!Object.hasOwn(IPC_INVOKE, channel)) throw new Error(`Unknown IPC channel: ${channel}`);
    deps.ipcMain.handle(channel, (event, ...args: unknown[]) =>
      dispatch(channel, handler, event, args),
    );
  }

  function removeHandler(channel: InvokeChannel): void {
    deps.ipcMain.removeHandler(channel);
  }

  /** Push an event to the main window. Returns false when it was not sent. */
  function emit<C extends EventChannel>(channel: C, payload: EventPayload<C>): boolean {
    if (!Object.hasOwn(IPC_EVENTS, channel)) throw new Error(`Unknown IPC event: ${channel}`);
    let out: unknown = payload;
    if (deps.validateOutputs) {
      const parsed = IPC_EVENTS[channel].safeParse(payload);
      if (!parsed.success) {
        logger.warn('event failed its schema', {
          channel,
          issues: issueSummary(parsed.error.issues),
        });
        return false;
      }
      out = parsed.data;
    }
    const contents = deps.getMainWebContents();
    if (!contents || contents.isDestroyed()) return false;
    if (!isAllowedSenderUrl(contents.getURL(), origin)) {
      logger.warn('event dropped: window is not on the app origin', { channel });
      return false;
    }
    contents.send(channel, out);
    return true;
  }

  return { registerHandler, removeHandler, emit, dispatch, origin };
}

export type IpcGateway = ReturnType<typeof createIpcGateway>;
