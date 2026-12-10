// Smoke end-to-end (CDU032b): the automated half of the plan's section 6 verification. The main
// services run in-process behind the real IPC gateway (composition root, scan service, plan
// registry, confirmation service, cleanup executor) and the real scanner utility entry, forked as
// a Node child, scans the fixture that scripts/make-smoke-fixture.sh builds with real git. Docker
// is switched off (the locator never finds a docker binary), so no docker command runs.
//
// The GUI steps stay manual (docs/plans/2026-12-08-cdu-impl.md, "User handoff checklist").
// Also asserts that a production renderer bundle carries no fake-client code.
import { execFileSync, fork, type ChildProcess } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { build, type InlineConfig } from 'vite';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  IPC_EVENTS,
  IPC_INVOKE,
  type CduApi,
  type CleanupPlan,
  type CleanupRunResult,
  type EventChannel,
  type InvokeChannel,
  type IpcResult,
  type ScanResult,
  type WorktreeItem,
} from '@shared/contracts';
import { execFileHardened } from '@node/exec/exec-core';
import { fromProcessIpc } from '@node/rpc/port-rpc';
import electronViteConfig from '../../../electron.vite.config';
import { aliases } from '../../../vite.aliases';
import { compose, type Composition } from '../compose';
import { createIpcGateway } from '../ipc/gateway';
import type { UtilityHostDeps } from '../utility/utility-host';

const ROOT = path.resolve(import.meta.dirname, '../../..');
const FIXTURE_SCRIPT = path.join(ROOT, 'scripts/make-smoke-fixture.sh');
const APP_URL = 'app://bundle/index.html';
const WEB_CONTENTS_ID = 7;
const STEP_TIMEOUT_MS = 60_000;

// ---- helpers -----------------------------------------------------------------------------------

function unwrap<T>(result: IpcResult<T>): T {
  if (!result.ok) throw new Error(`IPC call failed: ${result.error.code}`);
  return result.value;
}

function git(cwd: string, args: readonly string[]): string {
  return execFileSync('git', [...args], {
    cwd,
    encoding: 'utf8',
    env: {
      PATH: process.env['PATH'] ?? '/usr/bin:/bin',
      HOME: tmpdir(),
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      LANG: 'C',
    },
  });
}

function camel(channel: string): string {
  return channel.replace(/:(\w)/, (_, ch: string) => ch.toUpperCase());
}

/** The scanner entry, built once for a plain Node fork (same recipe as scanner-fork.test.ts). */
async function buildScannerEntry(outDir: string): Promise<string> {
  await build({
    configFile: false,
    root: ROOT,
    logLevel: 'error',
    resolve: { alias: { ...aliases } },
    ssr: { noExternal: true, target: 'node' },
    build: {
      ssr: path.join(ROOT, 'src/utility/scanner/index.ts'),
      outDir,
      emptyOutDir: true,
      minify: false,
      rollupOptions: { output: { format: 'es', entryFileNames: 'scanner.mjs' } },
    },
  });
  return path.join(outDir, 'scanner.mjs');
}

// ---- in-process main over the real gateway -----------------------------------------------------

interface Harness {
  client: CduApi;
  composition: Composition;
  dispose(): Promise<void>;
}

type IpcListener = (event: unknown, ...args: unknown[]) => Promise<unknown>;

async function makeHarness(options: {
  devRoot: string;
  scannerEntry: string;
  scratchHome: string;
  userDataDir: string;
}): Promise<Harness> {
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

  // The scanner runs as a plain Node child; an empty HOME keeps repo discovery off the
  // developer's real Claude project logs.
  let child: ChildProcess | null = null;
  const utilityDeps: UtilityHostDeps = {
    fork(entry) {
      const forked = fork(entry, [], {
        env: { ...process.env, HOME: options.scratchHome, TMPDIR: options.scratchHome },
        stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      });
      child = forked;
      return {
        postMessage: () => undefined,
        kill: () => forked.kill(),
        onExit: (listener) => void forked.on('exit', (code) => listener(code)),
      };
    },
    createChannel() {
      return { port1: fromProcessIpc(child as unknown as ChildProcess as never), port2: null };
    },
  };

  const composition = compose({
    userDataDir: options.userDataDir,
    homeDir: options.scratchHome,
    gateway,
    app: { on: () => undefined, removeListener: () => undefined, quit: () => undefined },
    dialog: { showOpenDialog: vi.fn() } as never,
    shell: { openExternal: vi.fn() } as never,
    getWindow: () => null,
    utilityDeps,
    entries: { scanner: options.scannerEntry, agentHost: '/unused/agent-host.js' },
    devRoots: [options.devRoot],
    // Real git, no docker and no claude: those candidates do not exist for this test, and the
    // login-shell PATH probe finds nothing.
    locatorDeps: {
      realpath: async (candidate) => {
        if (/\/(docker|claude)$/.test(candidate)) throw new Error('ENOENT');
        return realpath(candidate);
      },
      exec: async (binary, argv, opts) =>
        /\/(git|xcode-select)$/.test(binary)
          ? execFileHardened(binary, argv, opts)
          : { exitCode: 1, stdout: '', stderr: '', timedOut: false },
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
    composition,
    dispose: async () => {
      composition.dispose();
    },
  };
}

/**
 * Starts a forced scan and resolves with ITS final result. Other final scan:result events are
 * not this scan's: a cleanup re-emits the current result as a final with the same scannedAt
 * (ScanService.applyCleanupResult), so only a final newer than the scan that was current before
 * scanStart counts. A final carrying an error is the scan failing (the service re-emits the
 * previous good result with it), so it rejects instead of masquerading as fresh data.
 */
async function scanAndWait(client: CduApi): Promise<ScanResult> {
  const before = unwrap(await client.scanCurrent()).result?.scannedAt ?? 0;
  let unsubscribe: () => void = () => undefined;
  const done = new Promise<ScanResult>((resolve, reject) => {
    unsubscribe = client.onScanResult((result) => {
      if (!result.final) return;
      if (result.error !== undefined) {
        reject(new Error(`the scan failed: ${result.error.code} ${result.error.message}`));
      } else if (result.scannedAt > before) {
        resolve(result);
      }
    });
  });
  // A rejection that lands before the await below must not go unhandled.
  done.catch(() => undefined);
  try {
    unwrap(await client.scanStart({ force: true }));
    return await done;
  } finally {
    unsubscribe();
  }
}

/** Confirms a plan (with the given overrides), executes it and waits for the run's result. */
async function confirmAndRun(
  client: CduApi,
  plan: CleanupPlan,
  overrides: readonly string[] = [],
): Promise<CleanupRunResult> {
  const { confirmationToken } = unwrap(
    await client.planConfirm({
      planId: plan.planId,
      planHash: plan.planHash,
      overrides: [...overrides],
      typedConfirms: {},
    }),
  );
  let unsubscribe: () => void = () => undefined;
  const finished = new Promise<CleanupRunResult>((resolve) => {
    unsubscribe = client.onCleanupResult(resolve);
  });
  try {
    unwrap(await client.cleanupExecute({ planId: plan.planId, confirmationToken }));
    return await finished;
  } finally {
    unsubscribe();
  }
}

// ---- the cleanup smoke steps (plan section 6, steps 7 to 9) ------------------------------------

describe('smoke e2e: cleanup against the make-smoke-fixture.sh fixture', () => {
  let harness: Harness;
  let fixtureBase = '';
  let devRoot = '';
  let scratchDir = '';
  let scan: ScanResult;

  const worktree = (name: string): WorktreeItem => {
    const found = scan.worktrees.find((w) => path.basename(w.path) === name);
    if (found === undefined) throw new Error(`the scan has no worktree named ${name}`);
    return found;
  };

  beforeAll(async () => {
    const out = execFileSync('bash', [FIXTURE_SCRIPT], { encoding: 'utf8' }).trim();
    devRoot = realpathSync(out);
    fixtureBase = path.dirname(devRoot);
    // Only ever remove what the script created: a cdu-smoke-* directory under the temp dir.
    expect(path.basename(fixtureBase)).toMatch(/^cdu-smoke-/);
    expect(fixtureBase.startsWith(realpathSync(tmpdir()))).toBe(true);

    scratchDir = await realpath(await mkdtemp(path.join(tmpdir(), 'cdu-smoke-e2e-')));
    const scannerEntry = await buildScannerEntry(path.join(scratchDir, 'scanner-build'));
    const scratchHome = path.join(scratchDir, 'home');
    await mkdir(scratchHome, { recursive: true });
    harness = await makeHarness({
      devRoot,
      scannerEntry,
      scratchHome,
      userDataDir: path.join(scratchDir, 'user-data'),
    });
  }, STEP_TIMEOUT_MS);

  afterAll(async () => {
    await harness?.dispose();
    for (const dir of [scratchDir, fixtureBase]) {
      if (dir !== '' && /\/cdu-smoke(-e2e)?-[^/]+$/.test(dir)) {
        await rm(dir, { recursive: true, force: true });
      }
    }
  });

  it(
    'scans the fixture: merged and squash are safe, the unsaved states are not',
    async () => {
      scan = await scanAndWait(harness.client);
      expect(scan.error).toBeUndefined();
      const names = scan.worktrees.map((w) => path.basename(w.path)).sort();
      expect(names).toEqual(
        expect.arrayContaining([
          'alpha',
          'wt-build',
          'wt-dirty',
          'wt-merged',
          'wt-squash',
          'wt-unpushed',
          'beta',
          'wt-beta',
        ]),
      );
      expect(worktree('wt-merged').safety).toMatchObject({ removable: true, verdict: 'Safe' });
      expect(worktree('wt-squash').safety).toMatchObject({ removable: true, verdict: 'Safe' });
      expect(worktree('wt-dirty').safety.needsOverride).toBe(true);
      expect(worktree('wt-unpushed').safety.verdict).not.toBe('Safe');
      expect(worktree('wt-beta').safety.verdict).not.toBe('Safe');
      expect(worktree('alpha').safety.removable).toBe(false);
    },
    STEP_TIMEOUT_MS,
  );

  let dirtyStatusBefore = '';

  it(
    'removes wt-merged only: the plan shows the worktree remove command, wt-dirty stays excluded',
    async () => {
      const merged = worktree('wt-merged');
      const dirty = worktree('wt-dirty');
      dirtyStatusBefore = git(dirty.path, ['status', '--short']);
      expect(dirtyStatusBefore).toContain('README.md');

      const { planId } = unwrap(
        await harness.client.planCreate({
          itemIds: [merged.itemId, dirty.itemId],
          action: 'remove',
        }),
      );
      const plan = unwrap(await harness.client.planGet(planId));

      // The sheet's command: git -C <alpha common dir> worktree remove -- <wt-merged path>.
      const mergedItem = plan.items.find((item) => item.itemId === merged.itemId);
      expect(mergedItem?.argv).toEqual([
        ['git', '-C', path.join(devRoot, 'alpha', '.git'), 'worktree', 'remove', '--', merged.path],
      ]);
      // wt-dirty is in the plan but needs its override, which is not given.
      const dirtyItem = plan.items.find((item) => item.itemId === dirty.itemId);
      expect(dirtyItem?.evaluation.needsOverride).toBe(true);
      expect(dirtyItem?.requiredControls.map((c) => c.kind)).toEqual(['override']);

      const run = await confirmAndRun(harness.client, plan);
      const byItem = new Map(run.results.map((r) => [r.itemId, r]));
      expect(byItem.get(merged.itemId)?.status).toBe('removed');
      expect(byItem.get(dirty.itemId)).toMatchObject({
        status: 'skipped_blocked',
        reason: 'not_confirmed',
      });

      // On disk: wt-merged is gone from git's list and from the file system; wt-dirty is untouched.
      const listed = git(path.join(devRoot, 'alpha'), ['worktree', 'list', '--porcelain']);
      expect(listed).not.toContain('wt-merged');
      expect(listed).toContain(dirty.path);
      expect(existsSync(merged.path)).toBe(false);
      expect(git(dirty.path, ['status', '--short'])).toBe(dirtyStatusBefore);

      // audit_log: a started row and a final row for the removal command, none for wt-dirty's.
      const rows = harness.composition.cache
        .listAudit({ planId: plan.planId })
        .filter((row) => row.itemId === merged.itemId)
        .reverse();
      const removeRows = rows.filter((row) =>
        (JSON.parse(row.argvJson) as string[]).includes('remove'),
      );
      expect(removeRows.map((row) => row.result.split(' ')[0])).toEqual(['started', 'exit=0']);
      expect(JSON.parse(removeRows[0]?.argvJson ?? '[]')).toEqual(mergedItem?.argv[0]);
      const dirtyRows = harness.composition.cache
        .listAudit({ planId: plan.planId })
        .filter((row) => row.itemId === dirty.itemId);
      expect(dirtyRows.every((row) => !row.result.startsWith('exit='))).toBe(true);
    },
    STEP_TIMEOUT_MS,
  );

  it(
    'clear_build_dirs on wt-build removes node_modules and .next and leaves git status clean',
    async () => {
      // The cleanup invalidated the cached scan; scan again so the plan sees fresh facts.
      scan = await scanAndWait(harness.client);
      expect(scan.worktrees.some((w) => path.basename(w.path) === 'wt-merged')).toBe(false);
      const build = worktree('wt-build');
      expect(existsSync(path.join(build.path, 'node_modules'))).toBe(true);
      expect(existsSync(path.join(build.path, '.next'))).toBe(true);

      const { planId } = unwrap(
        await harness.client.planCreate({ itemIds: [build.itemId], action: 'clear_build_dirs' }),
      );
      const plan = unwrap(await harness.client.planGet(planId));
      const deletePaths = plan.items[0]?.deletePaths ?? [];
      expect(deletePaths.map((p) => path.relative(build.path, p)).sort()).toEqual([
        '.next',
        'node_modules',
      ]);

      const run = await confirmAndRun(harness.client, plan);
      expect(run.results.find((r) => r.itemId === build.itemId)?.status).toBe('removed');
      // The figure is a statfs delta, which concurrent writers (a parallel test run) can swallow
      // entirely (it read 0 in a loaded full-suite run), so only its shape is asserted here.
      expect(run.worktreeFreedBytes).toBeGreaterThanOrEqual(0);

      expect(existsSync(path.join(build.path, 'node_modules'))).toBe(false);
      expect(existsSync(path.join(build.path, '.next'))).toBe(false);
      expect(existsSync(path.join(build.path, 'src', 'app.js'))).toBe(true);
      expect(git(build.path, ['status', '--short'])).toBe('');

      const rows = harness.composition.cache
        .listAudit({ planId: plan.planId })
        .filter((row) => row.itemId === build.itemId)
        .reverse();
      expect(rows.map((row) => row.result.split(' ')[0])).toEqual(['started', 'removed']);
    },
    STEP_TIMEOUT_MS,
  );
});

// ---- production renderer bundle ----------------------------------------------------------------

/** Both strings exist only in the fake client and its scenario presets. */
const FAKE_CLIENT_MARKERS = ['[fake-ipc]', '/Users/mike/Documents/_dev'] as const;

async function renderBundleText(fakeIpc: boolean): Promise<string> {
  // The renderer section of the real electron-vite config, so the test builds what ships.
  const renderer = electronViteConfig.renderer;
  const config: InlineConfig = {
    ...renderer,
    configFile: false,
    mode: 'production',
    logLevel: 'error',
    ...(fakeIpc ? { define: { 'import.meta.env.VITE_FAKE_IPC': JSON.stringify('1') } } : {}),
    build: { ...renderer?.build, write: false, minify: true, emptyOutDir: false },
  };
  const output = await build(config);
  const outputs = Array.isArray(output) ? output : [output];
  const code: string[] = [];
  for (const result of outputs) {
    if (!('output' in result)) continue;
    for (const item of result.output) if (item.type === 'chunk') code.push(item.code);
  }
  return code.join('\n');
}

describe('smoke e2e: production renderer bundle', () => {
  it(
    'contains no fake-client code unless VITE_FAKE_IPC is set',
    async () => {
      const production = await renderBundleText(false);
      expect(production.length).toBeGreaterThan(100_000);
      for (const marker of FAKE_CLIENT_MARKERS) expect(production).not.toContain(marker);

      // Control: the same build with the flag on does carry them, so the check can fail.
      const withFake = await renderBundleText(true);
      for (const marker of FAKE_CLIENT_MARKERS) expect(withFake).toContain(marker);
    },
    STEP_TIMEOUT_MS,
  );
});
