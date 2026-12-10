// The composition root (spec 1.1, 5.1): builds every main-process service from injectable deps and
// registers every IPC channel through the gateway, exactly once. index.ts is the thin Electron
// entry that supplies the real app, dialog, shell, gateway and utility-process deps; tests supply
// fakes. Nothing here reads the environment: the dev-only overrides arrive as `devRoots` and
// `userDataDir`, already resolved by index.ts.
import { realpathSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import type { App, BaseWindow, Dialog, Shell } from 'electron';
import {
  ScannerEventSchema,
  ScannerResponseSchema,
  type ScannerEvent,
  type ScannerRequest,
  type ScannerResponse,
  type Settings,
  type SettingsView,
} from '@shared/contracts';
import { runRead } from '@node/exec/run-command';
import type { ToolLocatorDeps } from '@node/tool-locator';
import {
  createAgentHostClient,
  createAgentUtilityHost,
  prepareEmptyCwd,
  type AgentHostClient,
} from './agent/agent-host-client';
import { openCacheStore, type CacheStore } from './cache/cache-store';
import { createChatService, type ChatService } from './chat/chat-service';
import { createCleanupExecutor, type CleanupExecutor } from './cleanup/executor';
import { registerAppHandlers } from './ipc/app-handlers';
import { registerChatHandlers } from './ipc/chat-handlers';
import {
  cleanupEventSink,
  installQuitGuard,
  registerCleanupHandlers,
  type QuitGuardApp,
} from './ipc/cleanup-handlers';
import { registerDetailsHandlers } from './ipc/details-handlers';
import type { IpcGateway } from './ipc/gateway';
import { registerPlanHandlers } from './ipc/plan-handlers';
import { registerScanHandlers } from './ipc/scan-handlers';
import { registerSummaryHandlers } from './ipc/summary-handlers';
import { createOperationLock, type OperationLock } from './operation-lock';
import { createConfirmationService, type ConfirmationService } from './plan/confirmation';
import {
  createBuildDirLister,
  createDockerReclaimableReader,
  createPlanRegistry,
  type PlanRegistry,
} from './plan/plan-registry';
import { createScanService, type ScannerClient, type ScanService } from './scan/scan-service';
import { ScanRegistry } from './scan/scan-registry';
import { createSettingsService, type SettingsService } from './settings/settings-service';
import { createSummaryService, type SummaryService } from './summary/summary-service';
import { createToolProvider, type ToolProvider } from './tool-provider';
import { createUtilityHost, type UtilityHostDeps } from './utility/utility-host';

const COMMON_DIR_TIMEOUT_MS = 10_000;

export interface ComposeOptions {
  /** Electron's userData directory, or the dev override. */
  userDataDir: string;
  homeDir: string;
  gateway: Pick<IpcGateway, 'registerHandler' | 'emit'>;
  /** Electron's `app`: the quit guard listens for before-quit on it; system:quit calls quit(). */
  app: QuitGuardApp & Pick<App, 'quit'>;
  dialog: Pick<Dialog, 'showOpenDialog'>;
  shell: Pick<Shell, 'openExternal'>;
  getWindow: () => BaseWindow | null;
  utilityDeps: UtilityHostDeps;
  /** Built utility entry paths (UTILITY_ENTRIES). */
  entries: { scanner: string; agentHost: string };
  /** Dev override: scan these absolute directories instead of the settings' dev roots. */
  devRoots?: readonly string[];
  /** This installation's id; a reinstall asks for the delete disclaimer again. */
  installId?: string;
  now?: () => number;
  /** Test seams. */
  scanner?: ScannerClient;
  locatorDeps?: Partial<ToolLocatorDeps>;
}

export interface Composition {
  readonly cache: CacheStore;
  readonly lock: OperationLock;
  readonly registry: ScanRegistry;
  readonly settings: SettingsService;
  readonly tools: ToolProvider;
  readonly scan: ScanService;
  readonly plans: PlanRegistry;
  readonly confirmations: ConfirmationService;
  readonly executor: CleanupExecutor;
  readonly summary: SummaryService;
  readonly chat: ChatService;
  readonly agent: AgentHostClient;
  /** Settles once the empty agent working directory exists (0700). Never rejects. */
  readonly ready: Promise<void>;
  /** Stops the utility processes, removes the quit guard and closes the cache. */
  dispose(): void;
}

/** Settings whose dev roots are replaced by the dev override (stored settings stay untouched). */
function withDevRoots(base: SettingsService, devRoots: readonly string[]): SettingsService {
  const roots = devRoots.map((root) => {
    try {
      return realpathSync(root);
    } catch {
      return root;
    }
  });
  return {
    get: (): Settings => ({ ...base.get(), devRoots: roots }),
    set: (patch) => base.set(patch),
    getView: async (): Promise<SettingsView> => ({ ...(await base.getView()), devRoots: roots }),
  };
}

/** The git common dir of a worktree, as an absolute realpath; null when git cannot tell. */
function createCommonDirResolver(getGitPath: () => string | null) {
  return async (worktreePath: string): Promise<string | null> => {
    const binaryPath = getGitPath();
    if (binaryPath === null) return null;
    const res = await runRead('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      binaryPath,
      cwd: worktreePath,
      timeoutMs: COMMON_DIR_TIMEOUT_MS,
    });
    if (res.exitCode !== 0 || res.timedOut) return null;
    const dir = res.stdout.trim();
    return path.isAbsolute(dir) ? realpath(dir) : null;
  };
}

export function compose(options: ComposeOptions): Composition {
  const { gateway } = options;
  const now = options.now;
  const clock = now === undefined ? {} : { now };

  const cache = openCacheStore({ userDataDir: options.userDataDir });
  const lock = createOperationLock();
  const registry = new ScanRegistry();

  const baseSettings = createSettingsService({
    cache,
    home: options.homeDir,
    ...(options.installId === undefined ? {} : { installId: options.installId }),
  });
  const settings =
    options.devRoots !== undefined && options.devRoots.length > 0
      ? withDevRoots(baseSettings, options.devRoots)
      : baseSettings;

  const tools = createToolProvider({
    getScannedRoots: () => {
      const current = settings.get();
      return [...current.devRoots, ...current.addedPaths];
    },
    ...(options.locatorDeps === undefined ? {} : { locatorDeps: options.locatorDeps }),
  });

  const scannerHost =
    options.scanner === undefined
      ? createUtilityHost<ScannerResponse, ScannerEvent, ScannerRequest>({
          name: 'scanner',
          entryPath: options.entries.scanner,
          deps: options.utilityDeps,
          responseSchema: ScannerResponseSchema,
          eventSchema: ScannerEventSchema,
        })
      : null;
  const scanner: ScannerClient =
    options.scanner ?? (scannerHost as NonNullable<typeof scannerHost>);

  const resolveRepoCommonDir = createCommonDirResolver(() => tools.currentPaths().gitPath);
  const scan = createScanService({
    cache,
    lock,
    scanner,
    registry,
    getSettings: () => settings.get(),
    getToolPaths: () => tools.getToolPaths(),
    emitProgress: (progress) => {
      gateway.emit('scan:progress', progress);
    },
    emitResult: (result) => {
      gateway.emit('scan:result', result);
    },
    resolveRepoCommonDir,
    ...clock,
  });

  // The registry subscribes to scan completion itself: a finished scan makes every plan stale.
  const plans = createPlanRegistry({
    registry,
    lock,
    scan,
    readDockerReclaimable: createDockerReclaimableReader({
      getDockerPath: () => tools.currentPaths().dockerPath,
    }),
    listBuildDirCandidates: createBuildDirLister({
      getGitPath: () => tools.currentPaths().gitPath,
    }),
    resolveRepoCommonDir,
    ...clock,
  });
  const confirmations = createConfirmationService(plans, clock);

  const executor = createCleanupExecutor({
    lock,
    confirmations,
    plans,
    registry,
    cache,
    getToolPaths: () => tools.getToolPaths(),
    getSettings: () => settings.get(),
    getPinnedDaemon: () => {
      const docker = scan.current().result?.docker;
      return docker !== undefined && docker.state === 'ok'
        ? { contextName: docker.contextName, daemonId: docker.daemonId }
        : null;
    },
    applyToScan: (update) => scan.applyCleanupResult(update),
    homeDir: options.homeDir,
    ...cleanupEventSink(gateway),
    ...clock,
  });
  const removeQuitGuard = installQuitGuard(options.app, executor);

  const agentHost = createAgentUtilityHost({
    deps: options.utilityDeps,
    entryPath: options.entries.agentHost,
  });
  const agent = createAgentHostClient({
    host: agentHost,
    locator: tools.locator,
    userData: options.userDataDir,
    home: options.homeDir,
  });
  const summary = createSummaryService({ registry, cache, settings, agent });
  const chat = createChatService({
    registry,
    plans,
    agent,
    emit: (event) => {
      gateway.emit('chat:event', event);
    },
  });

  registerScanHandlers(gateway, scan);
  registerDetailsHandlers(gateway, { registry, settings });
  registerPlanHandlers(gateway, { plans, confirmations });
  registerCleanupHandlers(gateway, { executor });
  registerSummaryHandlers(gateway, { summary });
  registerChatHandlers(gateway, { chat });
  registerAppHandlers(gateway, {
    dialog: options.dialog,
    shell: options.shell,
    getWindow: options.getWindow,
    tools,
    app: options.app,
  });

  const ready = prepareEmptyCwd(options.userDataDir).then(
    () => undefined,
    () => undefined,
  );

  let disposed = false;
  return {
    cache,
    lock,
    registry,
    settings,
    tools,
    scan,
    plans,
    confirmations,
    executor,
    summary,
    chat,
    agent,
    ready,
    dispose() {
      if (disposed) return;
      disposed = true;
      removeQuitGuard();
      chat.dispose();
      confirmations.dispose();
      plans.dispose();
      scannerHost?.stop();
      agent.stop();
      cache.close();
    },
  };
}
