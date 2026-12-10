import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CduApi } from '@shared/contracts';
import {
  createIpcGateway,
  IpcError,
  isAllowedSenderUrl,
  type GatewayInvokeEvent,
  type GatewayWebContents,
} from '../gateway';

const bridge = vi.hoisted(() => ({
  exposed: new Map<string, unknown>(),
  invoke: vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({ ok: true, value: null })),
  on: vi.fn(),
  removeListener: vi.fn(),
}));

vi.mock('electron', () => ({
  contextBridge: {
    exposeInMainWorld: (key: string, value: unknown) => bridge.exposed.set(key, value),
  },
  ipcRenderer: { invoke: bridge.invoke, on: bridge.on, removeListener: bridge.removeListener },
}));

const APP_URL = 'app://bundle/index.html';
const MAIN_ID = 7;
const SENTINEL = 'SENTINEL_9f3c_private';

type Listener = (event: unknown, ...args: unknown[]) => unknown;

function setup(opts: { rendererUrl?: string; validateOutputs?: boolean; url?: string } = {}) {
  const handlers = new Map<string, Listener>();
  const ipcMain = {
    handle: vi.fn((channel: string, fn: Listener) => void handlers.set(channel, fn)),
    removeHandler: vi.fn((channel: string) => void handlers.delete(channel)),
  };
  const contents = {
    id: MAIN_ID,
    isDestroyed: () => false,
    getURL: () => opts.url ?? opts.rendererUrl ?? APP_URL,
    send: vi.fn<(channel: string, payload: unknown) => void>(),
  } satisfies GatewayWebContents;
  const logger = { warn: vi.fn() };
  const gateway = createIpcGateway({
    ipcMain: ipcMain as never,
    getMainWebContents: () => contents,
    rendererUrl: opts.rendererUrl ?? APP_URL,
    validateOutputs: opts.validateOutputs ?? true,
    logger,
  });
  const call = (channel: string, event: GatewayInvokeEvent, ...args: unknown[]) => {
    const fn = handlers.get(channel);
    if (!fn) throw new Error(`no handler for ${channel}`);
    return fn(event, ...args) as Promise<unknown>;
  };
  return { gateway, ipcMain, contents, logger, call };
}

function event(
  overrides: {
    url?: string;
    senderId?: number;
    parent?: object | null;
    processId?: number;
    routingId?: number;
    nullFrame?: boolean;
  } = {},
): GatewayInvokeEvent {
  const mainFrame = { processId: 3, routingId: 1 };
  return {
    senderFrame: overrides.nullFrame
      ? null
      : {
          url: overrides.url ?? APP_URL,
          parent: (overrides.parent ?? null) as never,
          processId: overrides.processId ?? mainFrame.processId,
          routingId: overrides.routingId ?? mainFrame.routingId,
        },
    sender: { id: overrides.senderId ?? MAIN_ID, mainFrame },
  };
}

let consoleSpies: ReturnType<typeof vi.spyOn>[] = [];
beforeEach(() => {
  consoleSpies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) =>
    vi.spyOn(console, m).mockImplementation(() => {}),
  );
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('gateway sender checks', () => {
  const rejected: [string, GatewayInvokeEvent][] = [
    ['null senderFrame', event({ nullFrame: true })],
    ['subframe (has parent)', event({ parent: {}, routingId: 2 })],
    ['frame that is not the main frame', event({ routingId: 99 })],
    ['frame from another process', event({ processId: 42 })],
    ['wrong webContents id', event({ senderId: MAIN_ID + 1 })],
    ['foreign https origin', event({ url: 'https://evil.example/index.html' })],
    ['same scheme, other host', event({ url: 'app://evil/index.html' })],
    ['different custom scheme', event({ url: 'evil://bundle/index.html' })],
    ['host with port', event({ url: 'app://bundle:8080/index.html' })],
    ['userinfo in front of the app host', event({ url: 'app://bundle@evil/index.html' })],
    ['credentials with the app host', event({ url: 'app://x:y@bundle/index.html' })],
    ['file: URL', event({ url: 'file:///Users/me/out/renderer/index.html' })],
    ['data: URL', event({ url: 'data:text/html,<script>1</script>' })],
    ['about:blank', event({ url: 'about:blank' })],
    ['unparseable URL', event({ url: 'not a url' })],
  ];

  it.each(rejected)(
    'returns UNAUTHORIZED_SENDER for %s without calling the handler',
    async (_n, ev) => {
      const { gateway, call } = setup();
      const handler = vi.fn(() => ({ status: 'started' as const }));
      gateway.registerHandler('scan:start', handler);
      const result = await call('scan:start', ev, { force: true });
      expect(result).toEqual({
        ok: false,
        error: { code: 'UNAUTHORIZED_SENDER', message: expect.any(String) },
      });
      expect(handler).not.toHaveBeenCalled();
    },
  );

  it('rejects when there is no main window', async () => {
    const handlers = new Map<string, Listener>();
    const gateway = createIpcGateway({
      ipcMain: {
        handle: (c: string, fn: Listener) => handlers.set(c, fn),
        removeHandler: () => {},
      } as never,
      getMainWebContents: () => null,
      rendererUrl: APP_URL,
      validateOutputs: true,
      logger: { warn: () => {} },
    });
    const handler = vi.fn(() => ({ status: 'started' as const }));
    gateway.registerHandler('scan:start', handler);
    const result = await handlers.get('scan:start')!(event(), { force: true });
    expect(result).toMatchObject({ ok: false, error: { code: 'UNAUTHORIZED_SENDER' } });
    expect(handler).not.toHaveBeenCalled();
  });

  it('accepts the main frame of the main window on the app origin', async () => {
    const { gateway, call } = setup();
    const handler = vi.fn(() => ({ status: 'started' as const }));
    gateway.registerHandler('scan:start', handler);
    const result = await call('scan:start', event({ url: 'app://bundle/some/route?x=1#y' }), {
      force: true,
    });
    expect(result).toEqual({ ok: true, value: { status: 'started' } });
    expect(handler).toHaveBeenCalledWith({ force: true });
  });

  it('in dev, compares against the dev server protocol + host exactly', () => {
    const origin = { protocol: 'http:', host: 'localhost:5173' };
    expect(isAllowedSenderUrl('http://localhost:5173/', origin)).toBe(true);
    expect(isAllowedSenderUrl('http://localhost:5174/', origin)).toBe(false);
    expect(isAllowedSenderUrl('https://localhost:5173/', origin)).toBe(false);
    expect(isAllowedSenderUrl('http://localhost.evil:5173/', origin)).toBe(false);
  });
});

describe('gateway argument validation', () => {
  it('returns VALIDATION_FAILED for an extra arg key', async () => {
    const { gateway, call } = setup();
    const handler = vi.fn(() => ({ status: 'started' as const }));
    gateway.registerHandler('scan:start', handler);
    const result = await call('scan:start', event(), { force: true, extra: 1 });
    expect(result).toMatchObject({ ok: false, error: { code: 'VALIDATION_FAILED' } });
    expect(handler).not.toHaveBeenCalled();
  });

  it('returns VALIDATION_FAILED for more than one argument', async () => {
    const { gateway, call } = setup();
    const handler = vi.fn(() => ({ status: 'started' as const }));
    gateway.registerHandler('scan:start', handler);
    const result = await call('scan:start', event(), { force: true }, { force: false });
    expect(result).toMatchObject({ ok: false, error: { code: 'VALIDATION_FAILED' } });
    expect(handler).not.toHaveBeenCalled();
  });

  it('returns VALIDATION_FAILED when a no-arg channel receives an argument', async () => {
    const { gateway, call } = setup();
    const handler = vi.fn(() => ({ cancelled: true }));
    gateway.registerHandler('scan:cancel', handler);
    expect(await call('scan:cancel', event(), {})).toMatchObject({
      ok: false,
      error: { code: 'VALIDATION_FAILED' },
    });
    expect(await call('scan:cancel', event(), undefined)).toEqual({
      ok: true,
      value: { cancelled: true },
    });
  });

  it('refuses to register a channel that is not in the contract', () => {
    const { gateway } = setup();
    expect(() => gateway.registerHandler('fs:rm' as never, () => null as never)).toThrow(
      /Unknown IPC channel/,
    );
  });
});

describe('gateway error mapping', () => {
  it('maps a thrown Error to INTERNAL with no stack and no message leak', async () => {
    const { gateway, call } = setup();
    gateway.registerHandler('scan:start', () => {
      throw new Error(`boom at /Users/me/${SENTINEL}`);
    });
    const result = await call('scan:start', event(), { force: true });
    expect(result).toEqual({ ok: false, error: { code: 'INTERNAL', message: 'Internal error' } });
    expect(JSON.stringify(result)).not.toContain(SENTINEL);
    expect(JSON.stringify(result)).not.toMatch(/stack|at .*\.ts/);
  });

  it('maps an IpcError to its taxonomy code', async () => {
    const { gateway, call } = setup();
    gateway.registerHandler('scan:start', () => {
      throw new IpcError('BUSY', 'A scan is already running', true);
    });
    expect(await call('scan:start', event(), { force: true })).toEqual({
      ok: false,
      error: { code: 'BUSY', message: 'A scan is already running', retryable: true },
    });
  });

  it('returns INTERNAL when a handler result fails its schema (unpackaged)', async () => {
    const { gateway, call } = setup({ validateOutputs: true });
    gateway.registerHandler('scan:start', () => ({ status: SENTINEL }) as never);
    const result = await call('scan:start', event(), { force: true });
    expect(result).toEqual({ ok: false, error: { code: 'INTERNAL', message: 'Internal error' } });
  });

  it('does not parse results when validation is off (packaged)', async () => {
    const { gateway, call } = setup({ validateOutputs: false });
    gateway.registerHandler('scan:start', () => ({ status: 'odd' }) as never);
    expect(await call('scan:start', event(), { force: true })).toEqual({
      ok: true,
      value: { status: 'odd' },
    });
  });
});

describe('gateway logging', () => {
  it('never logs args, zod received values or results', async () => {
    const { gateway, call, logger } = setup();
    gateway.registerHandler('scan:start', () => ({ status: SENTINEL }) as never);
    gateway.registerHandler('plan:confirm', () => {
      throw new Error(SENTINEL);
    });

    await call('scan:start', event(), { force: SENTINEL });
    await call('scan:start', event(), { force: true, [SENTINEL]: SENTINEL });
    await call('scan:start', event(), { force: true });
    await call('scan:start', event({ url: `https://${SENTINEL}.example/` }), { force: SENTINEL });
    await call('plan:confirm', event(), {
      planId: 'p1',
      planHash: 'h',
      overrides: [],
      typedConfirms: {},
    });

    expect(logger.warn).toHaveBeenCalled();
    const logged = JSON.stringify(logger.warn.mock.calls);
    expect(logged).not.toContain(SENTINEL);
    expect(logged).not.toContain('received');
    for (const spy of consoleSpies) expect(spy).not.toHaveBeenCalled();
  });
});

describe('gateway events', () => {
  const progress = { phase: 'git', repos: 1, worktrees: 2, bytes: 3, currentPath: null } as const;

  it('sends a valid event to the main window', () => {
    const { gateway, contents } = setup();
    expect(gateway.emit('scan:progress', progress)).toBe(true);
    expect(contents.send).toHaveBeenCalledWith('scan:progress', progress);
  });

  it('drops an event that fails its schema (unpackaged)', () => {
    const { gateway, contents, logger } = setup();
    expect(gateway.emit('scan:progress', { ...progress, bytes: -1 })).toBe(false);
    expect(contents.send).not.toHaveBeenCalled();
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('-1');
  });

  it('drops an event when the window is not on the app origin', () => {
    const { gateway, contents } = setup({ url: 'https://evil.example/' });
    expect(gateway.emit('scan:progress', progress)).toBe(false);
    expect(contents.send).not.toHaveBeenCalled();
  });
});

describe('preload bridge', () => {
  /** Every CduApi function name; `satisfies` makes the compiler reject a missing or extra key. */
  const EXPECTED = {
    scanStart: true,
    scanCancel: true,
    scanCurrent: true,
    worktreeDetails: true,
    dockerDetails: true,
    summaryGet: true,
    summaryRegenerate: true,
    settingsGet: true,
    settingsSet: true,
    authStatus: true,
    toolsStatus: true,
    planCreate: true,
    planGet: true,
    planConfirm: true,
    cleanupExecute: true,
    cleanupCurrent: true,
    cleanupCancel: true,
    chatSend: true,
    chatAbort: true,
    dialogPickDirectory: true,
    shellOpenExternal: true,
    systemOpenPrivacySettings: true,
    systemQuit: true,
    onScanProgress: true,
    onScanResult: true,
    onCleanupProgress: true,
    onCleanupResult: true,
    onChatEvent: true,
  } as const satisfies Record<keyof CduApi, true>;

  async function loadPreload() {
    bridge.exposed.clear();
    vi.resetModules();
    await import('../../../preload/index');
    const api = bridge.exposed.get('cdu') as Record<string, unknown>;
    expect(api).toBeDefined();
    return api;
  }

  it('exposes exactly the CduApi function names on window.cdu and nothing else', async () => {
    const api = await loadPreload();
    expect([...bridge.exposed.keys()]).toEqual(['cdu']);
    expect(Object.keys(api).sort()).toEqual(Object.keys(EXPECTED).sort());
    for (const value of Object.values(api)) expect(typeof value).toBe('function');
    expect(Object.isFrozen(api)).toBe(true);
  });

  it('invoke functions forward one argument on the contract channel', async () => {
    const api = await loadPreload();
    bridge.invoke.mockClear();
    await (api['scanStart'] as (a: unknown) => Promise<unknown>)({ force: true });
    await (api['scanCancel'] as () => Promise<unknown>)();
    expect(bridge.invoke.mock.calls).toEqual([
      ['scan:start', { force: true }],
      ['scan:cancel', undefined],
    ]);
  });

  it('subscriptions pass only the payload and return a working unsubscribe', async () => {
    const api = await loadPreload();
    bridge.on.mockClear();
    bridge.removeListener.mockClear();
    const listener = vi.fn();
    const unsubscribe = (api['onScanProgress'] as (l: unknown) => () => void)(listener);
    expect(bridge.on).toHaveBeenCalledWith('scan:progress', expect.any(Function));
    const forward = bridge.on.mock.calls[0]![1] as (e: unknown, p: unknown) => void;
    forward({ sender: 'ipcRenderer' }, { phase: 'git' });
    expect(listener).toHaveBeenCalledWith({ phase: 'git' });
    expect(listener.mock.calls[0]).toHaveLength(1);
    unsubscribe();
    unsubscribe();
    expect(bridge.removeListener).toHaveBeenCalledTimes(1);
    expect(bridge.removeListener).toHaveBeenCalledWith('scan:progress', forward);
  });
});
