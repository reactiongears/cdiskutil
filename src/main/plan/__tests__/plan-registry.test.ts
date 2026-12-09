import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_LIVE_PLANS, PLAN_TTL_MS, type CleanupPlan, type PlanItem } from '@shared/contracts';
import { isSafeBranchName, matchMutatingArgv } from '../../cleanup/run-mutating';
import * as runMutatingModule from '../../cleanup/run-mutating';
import { createIpcGateway, type GatewayInvokeEvent } from '../../ipc/gateway';
import { registerPlanHandlers } from '../../ipc/plan-handlers';
import {
  ArgvBuildError,
  dockerActionArgv,
  dockerBuilderPruneArgv,
  dockerContainerRmArgv,
  dockerImagePruneArgv,
  dockerImageRmArgv,
  dockerVolumeRmArgv,
  executionForceCount,
  gitBranchDeleteArgv,
  gitWorktreePruneArgv,
  gitWorktreeRemoveArgv,
  isDeletableBranchName,
  requiredForceCount,
} from '../argv';
import { createConfirmationService } from '../confirmation';
import { canonicalJson, computePlanHash, createDockerReclaimableReader } from '../plan-registry';
import {
  COMMON_DIR,
  CONTAINER_ID,
  CTX,
  IMAGE_ID,
  dockerEntry,
  errorCode,
  makeHarness,
  worktreeEntry,
} from './fixtures';

const fsSpies = vi.hoisted(() => ({ rm: vi.fn(), unlink: vi.fn(), rmdir: vi.fn() }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const spied = { ...actual, ...fsSpies };
  return { ...spied, default: spied };
});

vi.mock('../../cleanup/run-mutating', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../cleanup/run-mutating')>();
  return { ...actual, runMutating: vi.fn() };
});

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  fsSpies.rm.mockClear();
  fsSpies.unlink.mockClear();
  fsSpies.rmdir.mockClear();
});

function itemOf(plan: CleanupPlan, itemId: string): PlanItem {
  const item = plan.items.find((i) => i.itemId === itemId);
  if (item === undefined) throw new Error(`no item ${itemId}`);
  return item;
}

function labels(item: PlanItem): string[] {
  return item.requiredControls.map((c) => c.label);
}

// ---------------------------------------------------------------------------------------

describe('argv builders', () => {
  const path = '/Users/u/dev/repo-wt/a';

  it('builds exactly the run-mutating shapes, git -C <commonDir> and docker --context <ctx>', () => {
    const built = [
      gitWorktreeRemoveArgv(COMMON_DIR, path, 0),
      gitWorktreeRemoveArgv(COMMON_DIR, path, 1),
      gitWorktreeRemoveArgv(COMMON_DIR, path, 2),
      gitBranchDeleteArgv(COMMON_DIR, 'feat/x'),
      gitWorktreePruneArgv(COMMON_DIR),
      dockerContainerRmArgv(CTX, CONTAINER_ID),
      dockerImageRmArgv(CTX, IMAGE_ID),
      dockerVolumeRmArgv(CTX, 'mydb'),
      dockerBuilderPruneArgv(CTX),
      dockerImagePruneArgv(CTX),
      dockerActionArgv(CTX, 'builder-prune'),
      dockerActionArgv(CTX, 'image-prune'),
    ];
    for (const argv of built) {
      expect(() => matchMutatingArgv(argv, CTX)).not.toThrow();
      if (argv[0] === 'git') expect(argv.slice(0, 3)).toEqual(['git', '-C', COMMON_DIR]);
      else expect(argv.slice(0, 3)).toEqual(['docker', '--context', CTX]);
    }
    expect(gitWorktreeRemoveArgv(COMMON_DIR, path, 2)).toEqual([
      'git',
      '-C',
      COMMON_DIR,
      'worktree',
      'remove',
      '--force',
      '--force',
      '--',
      path,
    ]);
    expect(dockerBuilderPruneArgv(CTX)).toEqual([
      'docker',
      '--context',
      CTX,
      'builder',
      'prune',
      '--all',
      '--force',
    ]);
  });

  it('rejects malformed ids, flag-like names and unsafe paths', () => {
    const bad: (() => unknown)[] = [
      () => dockerContainerRmArgv(CTX, 'ABCDEF0123456'),
      () => dockerContainerRmArgv(CTX, 'abc'),
      () => dockerContainerRmArgv(CTX, `-${CONTAINER_ID}`),
      () => dockerImageRmArgv(CTX, `sha256:${IMAGE_ID}`),
      () => dockerImageRmArgv(CTX, 'nginx:latest'),
      () => dockerVolumeRmArgv(CTX, '-rf'),
      () => dockerVolumeRmArgv(CTX, '--all'),
      () => dockerVolumeRmArgv(CTX, 'a b'),
      () => dockerVolumeRmArgv('-H', 'mydb'),
      () => dockerActionArgv(CTX, 'system-prune'),
      () => gitBranchDeleteArgv(COMMON_DIR, '-D'),
      () => gitBranchDeleteArgv(COMMON_DIR, 'a..b'),
      () => gitWorktreeRemoveArgv('relative/.git', path, 0),
      () => gitWorktreeRemoveArgv('/', path, 0),
      () => gitWorktreeRemoveArgv(COMMON_DIR, 'a', 0),
      () => gitWorktreeRemoveArgv(COMMON_DIR, '/Users/u/../etc', 0),
      () => gitWorktreeRemoveArgv(COMMON_DIR, '/', 0),
      () => gitWorktreeRemoveArgv(COMMON_DIR, path, 3 as never),
    ];
    for (const fn of bad) expect(fn).toThrow(ArgvBuildError);
  });

  it('agrees with run-mutating on which branch names are safe', () => {
    const samples = [
      'main',
      'feat/x',
      '-D',
      '@',
      'HEAD',
      'a..b',
      'a b',
      'x.lock',
      '.hidden',
      'a//b',
      'a/',
      'a@{1}',
      'ok-name_1.2',
      'tab\tname',
      'x'.repeat(1025),
    ];
    for (const name of samples) expect(isDeletableBranchName(name)).toBe(isSafeBranchName(name));
  });

  it('derives --force only from reasons, and at execute time only with an override', () => {
    expect(requiredForceCount([])).toBe(0);
    expect(requiredForceCount(['unpushed'])).toBe(0);
    expect(requiredForceCount(['dirty'])).toBe(1);
    expect(requiredForceCount(['operation_in_progress'])).toBe(1);
    expect(requiredForceCount(['dirty', 'locked'])).toBe(2);
    expect(executionForceCount(['dirty', 'locked'], false)).toBe(0);
    expect(executionForceCount(['dirty', 'locked'], true)).toBe(2);
  });
});

// ---------------------------------------------------------------------------------------

describe('plan:create', () => {
  it('returns BUSY while a scan or a cleanup is running', async () => {
    const wt = worktreeEntry('a');
    const h = makeHarness([wt]);
    h.scan.scanning = true;
    expect(await errorCode(() => h.plans.create({ itemIds: [wt.itemId], action: 'remove' }))).toBe(
      'BUSY',
    );
    h.scan.scanning = false;
    h.heldBy.value = 'cleanup';
    expect(await errorCode(() => h.plans.create({ itemIds: [wt.itemId], action: 'remove' }))).toBe(
      'BUSY',
    );
    h.heldBy.value = null;
    await expect(h.plans.create({ itemIds: [wt.itemId], action: 'remove' })).resolves.toEqual({
      planId: 'plan-1',
    });
  });

  it('resolves ids only through the scan registry and checks the action per kind', async () => {
    const wt = worktreeEntry('a');
    const vol = dockerEntry('volume', 'cache');
    const h = makeHarness([wt, vol]);
    expect(
      await errorCode(() =>
        h.plans.create({ itemIds: ['wt:/Users/u/not-scanned'], action: 'remove' }),
      ),
    ).toBe('NOT_FOUND');
    expect(
      await errorCode(() =>
        h.plans.create({ itemIds: [wt.itemId, vol.itemId], action: 'clear_build_dirs' }),
      ),
    ).toBe('ACTION_NOT_APPLICABLE');

    // remove_with_branch on a Docker item is treated as remove.
    const { planId } = await h.plans.create({
      itemIds: [vol.itemId],
      action: 'remove_with_branch',
    });
    expect(itemOf(h.plans.get(planId), vol.itemId).argv).toEqual([
      ['docker', '--context', CTX, 'volume', 'rm', '--', 'cache'],
    ]);
  });

  it('builds worktree argv from registry data: force counts, prune, branch delete, primary', async () => {
    const clean = worktreeEntry('clean');
    const dirty = worktreeEntry('dirty', { flags: { dirty: true }, dirtyFileCount: 2 });
    const locked = worktreeEntry('locked', { flags: { locked: true } });
    const missing = worktreeEntry('missing', { flags: { missing: true } });
    const missingLocked = worktreeEntry('ml', { flags: { missing: true, locked: true } });
    const primary = worktreeEntry('primary', { flags: { primary: true } });
    const detached = worktreeEntry('det', { branch: null, flags: { detached: true } });
    const all = [clean, dirty, locked, missing, missingLocked, primary, detached];
    const h = makeHarness(all);

    const { planId } = await h.plans.create({
      itemIds: all.map((e) => e.itemId),
      action: 'remove_with_branch',
    });
    const plan = h.plans.get(planId);
    const rm = (p: string, ...forces: string[]) => [
      'git',
      '-C',
      COMMON_DIR,
      'worktree',
      'remove',
      ...forces,
      '--',
      p,
    ];
    const br = (b: string) => ['git', '-C', COMMON_DIR, 'branch', '-d', '--', b];
    const prune = ['git', '-C', COMMON_DIR, 'worktree', 'prune'];

    expect(itemOf(plan, clean.itemId).argv).toEqual([rm(clean.realpath), br('feat/clean')]);
    expect(itemOf(plan, dirty.itemId).argv).toEqual([
      rm(dirty.realpath, '--force'),
      br('feat/dirty'),
    ]);
    expect(itemOf(plan, locked.itemId).argv).toEqual([
      rm(locked.realpath, '--force', '--force'),
      br('feat/locked'),
    ]);
    expect(itemOf(plan, missing.itemId).argv).toEqual([prune, br('feat/missing')]);
    expect(itemOf(plan, missingLocked.itemId).argv).toEqual([
      rm(missingLocked.realpath, '--force', '--force'),
      br('feat/ml'),
    ]);
    expect(itemOf(plan, detached.itemId).argv).toEqual([rm(detached.realpath)]);
    const p = itemOf(plan, primary.itemId);
    expect(p.argv).toEqual([]);
    expect(p.evaluation.removable).toBe(false);
    expect(p.requiredControls).toEqual([]);

    for (const item of plan.items) {
      expect(item.fingerprint).toMatch(/^fp:/);
      for (const argv of item.argv) {
        expect(argv.slice(0, 3)).toEqual(['git', '-C', COMMON_DIR]);
        expect(() => matchMutatingArgv(argv, CTX)).not.toThrow();
      }
    }
  });

  it('blocks with repo_unresolved when the git common dir is unknown and cannot be resolved', async () => {
    const wt = worktreeEntry('a', { commonDir: '' });
    for (const resolve of [
      undefined,
      async () => null,
      async () => {
        throw new Error('git failed');
      },
      async () => 'relative/.git',
    ]) {
      const h = makeHarness([wt], resolve === undefined ? {} : { resolveRepoCommonDir: resolve });
      const { planId } = await h.plans.create({ itemIds: [wt.itemId], action: 'remove' });
      const item = itemOf(h.plans.get(planId), wt.itemId);
      expect(item.argv).toEqual([]);
      expect(item.evaluation).toMatchObject({ removable: false, verdict: 'Keep', tile: 'unknown' });
      expect(item.evaluation.reasons[0]).toBe('repo_unresolved');
    }
  });

  it('resolves an empty git common dir on demand and builds the argv with it', async () => {
    const wt = worktreeEntry('a', { commonDir: '' });
    const resolveRepoCommonDir = vi.fn(async () => COMMON_DIR);
    const h = makeHarness([wt], { resolveRepoCommonDir });
    const { planId } = await h.plans.create({
      itemIds: [wt.itemId],
      action: 'remove_with_branch',
    });
    const item = itemOf(h.plans.get(planId), wt.itemId);
    expect(resolveRepoCommonDir).toHaveBeenCalledWith(wt.realpath);
    expect(item.evaluation.removable).toBe(true);
    expect(item.argv.length).toBeGreaterThan(0);
    for (const argv of item.argv) expect(argv.slice(0, 3)).toEqual(['git', '-C', COMMON_DIR]);

    // A stored common dir is used as is; the resolver is not consulted.
    const known = worktreeEntry('b');
    const h2 = makeHarness([known], { resolveRepoCommonDir });
    resolveRepoCommonDir.mockClear();
    await h2.plans.create({ itemIds: [known.itemId], action: 'remove' });
    expect(resolveRepoCommonDir).not.toHaveBeenCalled();
  });

  it('builds Docker argv with the pinned context and a typed name for database volumes', async () => {
    const img = dockerEntry('image', IMAGE_ID);
    const ctr = dockerEntry('container', CONTAINER_ID);
    const db = dockerEntry('volume', 'mydb', { database: true });
    const used = dockerEntry('volume', 'busy', { inUse: true });
    const h = makeHarness([img, ctr, db, used]);
    const { planId } = await h.plans.create({
      itemIds: [img.itemId, ctr.itemId, db.itemId, used.itemId],
      action: 'remove',
    });
    const plan = h.plans.get(planId);
    expect(itemOf(plan, img.itemId).argv).toEqual([
      ['docker', '--context', CTX, 'image', 'rm', '--', IMAGE_ID],
    ]);
    expect(itemOf(plan, ctr.itemId).argv).toEqual([
      ['docker', '--context', CTX, 'container', 'rm', '--', CONTAINER_ID],
    ]);
    const dbItem = itemOf(plan, db.itemId);
    expect(dbItem.kind).toBe('docker_volume');
    expect(dbItem.expectedTypedName).toBe('mydb');
    expect(dbItem.requiredControls.map((c) => c.kind)).toEqual(['typed_confirm']);
    expect(itemOf(plan, used.itemId).argv).toEqual([]);
    for (const item of plan.items) {
      for (const argv of item.argv) expect(() => matchMutatingArgv(argv, CTX)).not.toThrow();
    }
  });

  it('blocks Docker items when the scan had no usable Docker context', async () => {
    const img = dockerEntry('image', IMAGE_ID);
    const h = makeHarness([img]);
    h.scan.docker = { state: 'not_running', contextName: null, daemonId: null, vmDiskBytes: null };
    const { planId } = await h.plans.create({ itemIds: [img.itemId], action: 'remove' });
    const item = itemOf(h.plans.get(planId), img.itemId);
    expect(item.argv).toEqual([]);
    expect(item.evaluation.removable).toBe(false);
  });

  it('gives bulk actions a reclaimable figure from a fresh docker system df', async () => {
    const builder = dockerEntry('action', 'builder-prune', { sizeBytes: 1 });
    const images = dockerEntry('action', 'image-prune', { sizeBytes: 1 });
    const h = makeHarness([builder, images]);
    const ids = [builder.itemId, images.itemId];

    const first = h.plans.get((await h.plans.create({ itemIds: ids, action: 'remove' })).planId);
    expect(h.readDockerReclaimable).toHaveBeenCalledWith(CTX);
    expect(itemOf(first, builder.itemId).reclaimableBytes).toBe(5_000);
    expect(itemOf(first, images.itemId).reclaimableBytes).toBe(7_000);
    expect(itemOf(first, builder.itemId).argv).toEqual([
      ['docker', '--context', CTX, 'builder', 'prune', '--all', '--force'],
    ]);
    expect(itemOf(first, images.itemId).argv).toEqual([
      ['docker', '--context', CTX, 'image', 'prune', '--force'],
    ]);

    // A second plan reads df again rather than reusing the first figure.
    h.readDockerReclaimable.mockResolvedValueOnce({ builderCacheBytes: 9, imagesBytes: 8 });
    const second = h.plans.get((await h.plans.create({ itemIds: ids, action: 'remove' })).planId);
    expect(h.readDockerReclaimable).toHaveBeenCalledTimes(2);
    expect(itemOf(second, builder.itemId).reclaimableBytes).toBe(9);
    expect(itemOf(second, images.itemId).sizeBytes).toBe(8);

    h.readDockerReclaimable.mockResolvedValueOnce(null);
    expect(await errorCode(() => h.plans.create({ itemIds: ids, action: 'remove' }))).toBe(
      'DOCKER_UNAVAILABLE',
    );
  });

  it('lists qualified build dirs as absolute deletePaths for clear_build_dirs', async () => {
    const wt = worktreeEntry('a', {
      buildDirs: [
        { name: 'node_modules', path: 'node_modules', sizeBytes: 300 },
        { name: 'dist', path: 'packages/a/dist', sizeBytes: 20 },
        { name: 'coverage', path: 'coverage', sizeBytes: 5 },
      ],
    });
    const primary = worktreeEntry('p', { flags: { primary: true } });
    const h = makeHarness([wt, primary]);
    const { planId } = await h.plans.create({
      itemIds: [wt.itemId, primary.itemId],
      action: 'clear_build_dirs',
    });
    const plan = h.plans.get(planId);
    const item = itemOf(plan, wt.itemId);
    expect(item.argv).toEqual([]);
    expect(item.deletePaths).toEqual([
      `${wt.realpath}/node_modules`,
      `${wt.realpath}/packages/a/dist`,
    ]);
    expect(item.sizeBytes).toBe(320);
    expect(h.listBuildDirCandidates).toHaveBeenCalledWith(wt.realpath);
    expect(h.listBuildDirCandidates).toHaveBeenCalledTimes(1); // never for the primary checkout
    expect(itemOf(plan, primary.itemId).deletePaths).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------

describe('requiredControls labels', () => {
  it('uses the exact loss wording for each fixture', async () => {
    const entries = {
      both: worktreeEntry('both', { flags: { dirty: true, unpushed: 3 }, dirtyFileCount: 7 }),
      one: worktreeEntry('one', { flags: { dirty: true }, dirtyFileCount: 1 }),
      noRemote: worktreeEntry('nr', { flags: { unpushed: 'unknown' } }),
      locked: worktreeEntry('locked', { flags: { locked: true } }),
      detached: worktreeEntry('det', { branch: null, flags: { detached: true } }),
      merging: worktreeEntry('merging', { operationInProgress: 'merge' }),
      missingLocked: worktreeEntry('ml', { flags: { missing: true, locked: true } }),
    };
    const h = makeHarness(Object.values(entries));
    const { planId } = await h.plans.create({
      itemIds: Object.values(entries).map((e) => e.itemId),
      action: 'remove',
    });
    const plan = h.plans.get(planId);
    const of = (e: { itemId: string }) => labels(itemOf(plan, e.itemId));

    expect(of(entries.both)).toEqual([
      'I understand 7 uncommitted files and 3 unpushed commits will be lost',
    ]);
    expect(of(entries.one)).toEqual(['I understand 1 uncommitted file will be lost']);
    expect(of(entries.noRemote)).toEqual([
      'I understand any unpushed commits will be lost (this repo has no remote to compare against)',
    ]);
    expect(of(entries.locked)).toEqual(['I understand this locked worktree will be force-removed']);
    expect(of(entries.detached)).toEqual([
      'I understand detached HEAD a1b2c3d may become unreachable',
    ]);
    expect(of(entries.merging)).toEqual(['I understand the merge in progress will be lost']);
    expect(of(entries.missingLocked)).toEqual([
      'I understand this locked worktree will be force-removed',
    ]);
    for (const item of plan.items) {
      expect(item.evaluation.needsOverride).toBe(true);
      expect(item.requiredControls.every((c) => c.kind === 'override')).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------------------

describe('plan hashing', () => {
  it('canonical JSON ignores key order at every depth', () => {
    const a = { b: 1, a: { y: [1, { q: 1, p: 2 }], x: 'z' }, u: undefined };
    const b = { a: { x: 'z', y: [1, { p: 2, q: 1 }] }, b: 1 };
    expect(canonicalJson(a)).toBe(canonicalJson(b));
    expect(canonicalJson(a)).toBe('{"a":{"x":"z","y":[1,{"p":2,"q":1}]},"b":1}');
  });

  it('planHash is identical for key-reordered input and matches the stored plan', async () => {
    const wt = worktreeEntry('a', { flags: { dirty: true }, dirtyFileCount: 2 });
    const h = makeHarness([wt]);
    const plan = h.plans.get(
      (await h.plans.create({ itemIds: [wt.itemId], action: 'remove' })).planId,
    );
    expect(computePlanHash({ planId: plan.planId, items: plan.items })).toBe(plan.planHash);

    const reordered = plan.items.map((item) =>
      Object.fromEntries(Object.entries(item).reverse()),
    ) as PlanItem[];
    expect(computePlanHash({ items: reordered, planId: plan.planId })).toBe(plan.planHash);
    expect(plan.planHash).toMatch(/^[0-9a-f]{64}$/);

    const changed = [{ ...plan.items[0]!, argv: [] }];
    expect(computePlanHash({ planId: plan.planId, items: changed })).not.toBe(plan.planHash);
  });
});

// ---------------------------------------------------------------------------------------

describe('plan lifecycle', () => {
  it('expires at 15 minutes (fake clock): plan:get then returns PLAN_EXPIRED', async () => {
    const wt = worktreeEntry('a');
    const h = makeHarness([wt]);
    const { planId } = await h.plans.create({ itemIds: [wt.itemId], action: 'remove' });
    const created = h.clock.now;
    expect(h.plans.get(planId).expiresAt).toBe(created + PLAN_TTL_MS);

    h.clock.now = created + PLAN_TTL_MS - 1;
    expect(h.plans.get(planId).planId).toBe(planId);
    h.clock.now = created + PLAN_TTL_MS;
    expect(await errorCode(() => h.plans.get(planId))).toBe('PLAN_EXPIRED');
    expect(await errorCode(() => h.plans.get('never-created'))).toBe('NOT_FOUND');
  });

  it('keeps at most 20 live plans: the 21st evicts the oldest', async () => {
    const wt = worktreeEntry('a');
    const h = makeHarness([wt]);
    const ids: string[] = [];
    for (let i = 0; i < MAX_LIVE_PLANS + 1; i++) {
      ids.push((await h.plans.create({ itemIds: [wt.itemId], action: 'remove' })).planId);
    }
    expect(await errorCode(() => h.plans.get(ids[0]!))).toBe('PLAN_EXPIRED');
    for (const id of ids.slice(1)) expect(h.plans.get(id).planId).toBe(id);
  });

  it('turns every plan stale when a scan completes', async () => {
    const wt = worktreeEntry('a');
    const h = makeHarness([wt]);
    const { planId } = await h.plans.create({ itemIds: [wt.itemId], action: 'remove' });
    expect(h.plans.get(planId).stale).toBe(false);
    h.scan.complete();
    expect(h.plans.get(planId).stale).toBe(true);
    expect(await errorCode(() => h.plans.requireConfirmable(planId))).toBe('PLAN_STALE');
  });

  it('stores a plan stale when a scan completed while it was being built', async () => {
    const action = dockerEntry('action', 'builder-prune');
    const h = makeHarness([action]);
    h.readDockerReclaimable.mockImplementationOnce(async () => {
      h.scan.complete();
      return { builderCacheBytes: 1, imagesBytes: 1 };
    });
    const { planId } = await h.plans.create({ itemIds: [action.itemId], action: 'remove' });
    expect(h.plans.get(planId).stale).toBe(true);
  });

  it('plan:get returns a copy: mutating it does not change the stored plan', async () => {
    const wt = worktreeEntry('a');
    const h = makeHarness([wt]);
    const { planId } = await h.plans.create({ itemIds: [wt.itemId], action: 'remove' });
    const copy = h.plans.get(planId);
    copy.items[0]!.argv[0]![0] = 'rm';
    expect(h.plans.get(planId).items[0]!.argv[0]![0]).toBe('git');
    expect(Object.isFrozen(h.plans.requireConfirmable(planId).items[0]!.argv)).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------

describe('plan IPC: the renderer can never supply paths or argv', () => {
  const APP_URL = 'app://bundle/index.html';
  type Listener = (event: unknown, ...args: unknown[]) => unknown;
  // Loosely typed on purpose: the tests read fields of several channels' results.
  type IpcReply = {
    ok: boolean;
    value: { planId: string; planHash: string; items: unknown; confirmationToken: string };
    error?: { code: string };
  };

  function setup() {
    const wt = worktreeEntry('a');
    const db = dockerEntry('volume', 'mydb', { database: true });
    const h = makeHarness([wt, db]);
    const handlers = new Map<string, Listener>();
    const gateway = createIpcGateway({
      ipcMain: {
        handle: (channel: string, fn: Listener) => void handlers.set(channel, fn),
        removeHandler: () => {},
      } as never,
      getMainWebContents: () => ({
        id: 7,
        isDestroyed: () => false,
        getURL: () => APP_URL,
        send: () => {},
      }),
      rendererUrl: APP_URL,
      validateOutputs: true,
      logger: { warn: () => {} },
    });
    const confirmations = createConfirmationService(h.plans, { now: () => h.clock.now });
    registerPlanHandlers(gateway, { plans: h.plans, confirmations });
    const event: GatewayInvokeEvent = {
      senderFrame: { url: APP_URL, parent: null, processId: 3, routingId: 1 } as never,
      sender: { id: 7, mainFrame: { processId: 3, routingId: 1 } },
    };
    const call = (channel: string, arg: unknown) =>
      handlers.get(channel)!(event, arg) as Promise<IpcReply>;
    return { h, wt, db, call };
  }

  it('rejects extra keys and raw paths, and returns NOT_FOUND for unknown ids', async () => {
    const { wt, call } = setup();
    const withArgv = await call('plan:create', {
      itemIds: [wt.itemId],
      action: 'remove',
      argv: [['rm', '-rf', '/']],
    });
    expect(withArgv).toMatchObject({ ok: false, error: { code: 'VALIDATION_FAILED' } });
    const rawPath = await call('plan:create', { itemIds: ['/Users/u/dev/repo'], action: 'remove' });
    expect(rawPath).toMatchObject({ ok: false, error: { code: 'VALIDATION_FAILED' } });
    const unknown = await call('plan:create', {
      itemIds: ['wt:/Users/u/elsewhere'],
      action: 'remove',
    });
    expect(unknown).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });

    const created = await call('plan:create', { itemIds: [wt.itemId], action: 'remove' });
    expect(created.ok).toBe(true);
    const planId = created.value.planId as string;
    const got = await call('plan:get', planId);
    expect(got.ok).toBe(true);
    const confirmExtra = await call('plan:confirm', {
      planId,
      planHash: got.value.planHash,
      overrides: [],
      typedConfirms: {},
      items: got.value.items,
    });
    expect(confirmExtra).toMatchObject({ ok: false, error: { code: 'VALIDATION_FAILED' } });
    const confirmed = await call('plan:confirm', {
      planId,
      planHash: got.value.planHash,
      overrides: [],
      typedConfirms: {},
    });
    expect(confirmed.ok).toBe(true);
    expect(confirmed.value.confirmationToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it('performs zero runMutating or fs.rm calls during plan:create, plan:get and plan:confirm', async () => {
    const { wt, db, call } = setup();
    const created = await call('plan:create', {
      itemIds: [wt.itemId, db.itemId],
      action: 'remove',
    });
    const got = await call('plan:get', created.value.planId);
    await call('plan:confirm', {
      planId: created.value.planId,
      planHash: got.value.planHash,
      overrides: [],
      typedConfirms: { [db.itemId]: 'mydb' },
    });
    expect(vi.mocked(runMutatingModule.runMutating)).not.toHaveBeenCalled();
    expect(fsSpies.rm).not.toHaveBeenCalled();
    expect(fsSpies.unlink).not.toHaveBeenCalled();
    expect(fsSpies.rmdir).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------------------

describe('createDockerReclaimableReader', () => {
  it('runs a pinned-context system df read and parses the reclaimable figures', async () => {
    const run = vi.fn(async () => ({
      exitCode: 0,
      timedOut: false,
      stdout: [
        '{"Type":"Images","Reclaimable":"1.5kB (10%)"}',
        '{"Type":"Build Cache","Reclaimable":"2kB"}',
      ].join('\n'),
      stderr: '',
    }));
    const read = createDockerReclaimableReader({
      getDockerPath: () => '/usr/local/bin/docker',
      run: run as never,
    });
    const result = await read(CTX);
    expect(run).toHaveBeenCalledWith(
      'docker',
      ['--context', CTX, 'system', 'df', '--format', '{{json .}}'],
      expect.objectContaining({ binaryPath: '/usr/local/bin/docker', pinnedContext: CTX }),
    );
    expect(result).not.toBeNull();
    expect(result!.imagesBytes).toBeGreaterThan(0);
    expect(result!.builderCacheBytes).toBeGreaterThan(0);

    run.mockResolvedValueOnce({ exitCode: 1, timedOut: false, stdout: '', stderr: '' });
    expect(await read(CTX)).toBeNull();
    expect(await createDockerReclaimableReader({ getDockerPath: () => null })(CTX)).toBeNull();
  });
});
