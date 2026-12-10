// Runs the shared plan-behaviour suite against the scenario fake and against the real main-process
// services (composition root, real gateway, real plan registry, confirmation service and cleanup
// executor) driven in-process. The scanner is a scripted fake; no git or Docker command runs.
import { mkdtempSync, realpathSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { vi } from 'vitest';
import {
  IPC_EVENTS,
  IPC_INVOKE,
  type CduApi,
  type EventChannel,
  type InvokeChannel,
  type ScannerResponse,
} from '@shared/contracts';
import {
  planBehaviourSuite,
  type PlanBehaviourHarness,
} from '../../../tests/contract/plan-behaviour.suite';
import { buildFixtureScan, FIXTURE_SCANNED_AT } from '../../renderer/ipc/fixtures';
import { createFakeClient } from '../../renderer/ipc/fake-client';
import { compose } from '../compose';
import { createIpcGateway } from '../ipc/gateway';
import type { ScannerClient } from '../scan/scan-service';

const APP_URL = 'app://bundle/index.html';
const WEB_CONTENTS_ID = 7;

// ---- the fake client ---------------------------------------------------------------------------

function makeFakeHarness(): PlanBehaviourHarness {
  let now = FIXTURE_SCANNED_AT + 1000;
  // A little latency keeps the fake's scan in flight long enough to observe BUSY.
  const fake = createFakeClient({ now: () => now, latencyMs: 2 });
  return {
    client: fake,
    advance: (ms) => {
      now += ms;
    },
    holdNextScan: () => () => undefined,
    dispose: () => fake.dispose(),
  };
}

// ---- in-process main ---------------------------------------------------------------------------

type IpcListener = (event: unknown, ...args: unknown[]) => Promise<unknown>;

function camel(channel: string): string {
  return channel.replace(/:(\w)/, (_, ch: string) => ch.toUpperCase());
}

async function makeMainHarness(): Promise<PlanBehaviourHarness> {
  const userDataDir = realpathSync(mkdtempSync(path.join(tmpdir(), 'cdu-main-ud-')));
  const homeDir = realpathSync(mkdtempSync(path.join(tmpdir(), 'cdu-main-home-')));
  let now = FIXTURE_SCANNED_AT + 1000;

  // The real gateway over a fake ipcMain and a fake window, so every call passes the sender,
  // argument and result checks exactly as in the app.
  const handlers = new Map<string, IpcListener>();
  const eventListeners = new Map<string, Set<(payload: unknown) => void>>();
  const ipcMain = {
    handle: (channel: string, fn: IpcListener) => void handlers.set(channel, fn),
    removeHandler: (channel: string) => void handlers.delete(channel),
  };
  const contents = {
    id: WEB_CONTENTS_ID,
    isDestroyed: () => false,
    getURL: () => APP_URL,
    send: (channel: string, payload: unknown) => {
      for (const listener of [...(eventListeners.get(channel) ?? [])]) listener(payload);
    },
  };
  const gateway = createIpcGateway({
    ipcMain: ipcMain as never,
    getMainWebContents: () => contents,
    rendererUrl: APP_URL,
    validateOutputs: true,
    logger: { warn: vi.fn() },
  });
  const senderEvent = {
    senderFrame: { url: APP_URL, parent: null, processId: 1, routingId: 2 },
    sender: { id: WEB_CONTENTS_ID, mainFrame: { processId: 1, routingId: 2 } },
  };

  // A scripted scanner: always the fixture scan, optionally held until released.
  let gate: Promise<void> | null = null;
  const scanner: ScannerClient = {
    async request(payload): Promise<ScannerResponse> {
      if (payload.type !== 'scan') throw new Error('the scripted scanner only answers scans');
      const held = gate;
      gate = null;
      if (held !== null) await held;
      return { type: 'result', requestId: payload.requestId, result: buildFixtureScan(now) };
    },
    onEvent: () => () => undefined,
  };

  const quitListeners: unknown[] = [];
  const composition = compose({
    userDataDir,
    homeDir,
    gateway,
    app: {
      on: (_event, listener) => void quitListeners.push(listener),
      removeListener: () => undefined,
      quit: () => undefined,
    },
    dialog: { showOpenDialog: vi.fn() } as never,
    shell: { openExternal: vi.fn() } as never,
    getWindow: () => null,
    utilityDeps: {
      fork: () => {
        throw new Error('no utility process in this test');
      },
      createChannel: () => {
        throw new Error('no utility process in this test');
      },
    },
    entries: { scanner: '/unused/scanner.js', agentHost: '/unused/agent-host.js' },
    now: () => now,
    scanner,
    // No git or Docker is found, so the executor has nothing it could run.
    locatorDeps: {
      realpath: async () => {
        throw new Error('ENOENT');
      },
      stat: async () => {
        throw new Error('ENOENT');
      },
      exec: async () => ({ exitCode: 1, stdout: '', stderr: '', timedOut: false }),
    },
  });
  await composition.ready;

  const client: Record<string, unknown> = {};
  for (const channel of Object.keys(IPC_INVOKE) as InvokeChannel[]) {
    client[camel(channel)] = (args?: unknown) => {
      const handler = handlers.get(channel);
      if (handler === undefined) throw new Error(`no handler registered for ${channel}`);
      return handler(senderEvent, ...(args === undefined ? [] : [args]));
    };
  }
  for (const channel of Object.keys(IPC_EVENTS) as EventChannel[]) {
    const name = camel(channel);
    client[`on${name.charAt(0).toUpperCase()}${name.slice(1)}`] = (
      listener: (payload: unknown) => void,
    ) => {
      const set = eventListeners.get(channel) ?? new Set();
      set.add(listener);
      eventListeners.set(channel, set);
      return () => set.delete(listener);
    };
  }

  return {
    client: client as unknown as CduApi,
    advance: (ms) => {
      now += ms;
    },
    holdNextScan: () => {
      let release: () => void = () => undefined;
      gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      return release;
    },
    dispose: async () => {
      composition.dispose();
      await Promise.all(
        [userDataDir, homeDir].map((dir) => rm(dir, { recursive: true, force: true })),
      );
    },
  };
}

planBehaviourSuite('createFakeClient', makeFakeHarness);
planBehaviourSuite('in-process main', makeMainHarness);
