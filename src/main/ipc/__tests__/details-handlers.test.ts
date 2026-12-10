import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_SETTINGS,
  IPC_INVOKE,
  type DockerItem,
  type InvokeArgs,
  type InvokeChannel,
  type InvokeResult,
  type WorktreeItem,
} from '@shared/contracts';
import { openCacheStore, type CacheStore } from '../../cache/cache-store';
import { ScanRegistry } from '../../scan/scan-registry';
import { createSettingsService, type SettingsService } from '../../settings/settings-service';
import { registerDetailsHandlers, buildSizeTree } from '../details-handlers';
import { registerScanHandlers } from '../scan-handlers';
import { IpcError } from '../gateway';
import type { ScanService } from '../../scan/scan-service';

type AnyHandler = (args: never) => unknown;

function fakeGateway() {
  const handlers = new Map<string, AnyHandler>();
  return {
    registerHandler: (channel: InvokeChannel, handler: AnyHandler) => {
      if (!Object.hasOwn(IPC_INVOKE, channel)) throw new Error(`unknown ${channel}`);
      handlers.set(channel, handler);
    },
    call: async <C extends InvokeChannel>(
      channel: C,
      args?: InvokeArgs<C>,
    ): Promise<InvokeResult<C>> => {
      const handler = handlers.get(channel);
      if (!handler) throw new Error(`no handler for ${channel}`);
      return (await handler(args as never)) as InvokeResult<C>;
    },
    has: (channel: string) => handlers.has(channel),
  };
}

const SAFETY: WorktreeItem['safety'] = {
  removable: false,
  needsOverride: false,
  needsTypedConfirm: false,
  verdict: 'Keep',
  tile: 'unknown',
  reasons: [],
};

function worktree(realpath: string, over: Partial<WorktreeItem> = {}): WorktreeItem {
  return {
    itemId: `wt:${realpath}`,
    path: realpath,
    repo: 'repo',
    branch: 'main',
    headSha: 'a'.repeat(40),
    flags: {
      primary: false,
      merged: false,
      dirty: false,
      unpushed: 0,
      detached: false,
      locked: false,
      prunable: false,
      missing: false,
      stale: false,
    },
    dirtyFileCount: 0,
    operationInProgress: null,
    lastTouched: 1,
    lastTouchedSource: 'head_commit',
    sizeBytes: 1000,
    breakdown: [
      { path: 'src', sizeBytes: 300 },
      { path: 'src/lib', sizeBytes: 200 },
      { path: 'docs', sizeBytes: 50 },
    ],
    buildDirs: [],
    safety: SAFETY,
    ahead: null,
    behind: null,
    ...over,
  };
}

const volume: DockerItem = {
  itemId: 'dk:volume:pgdata',
  dockerKind: 'volume',
  dockerId: 'pgdata',
  name: 'pgdata',
  sizeBytes: 10,
  inUse: false,
  createdAt: '2026-01-01T00:00:00Z',
  meta: { referencedByContainers: ['web', 'db'] },
  safety: SAFETY,
};

let tmp: string;
let cache: CacheStore;
let settings: SettingsService;
let registry: ScanRegistry;
let gateway: ReturnType<typeof fakeGateway>;
let home: string;
let cwds: string[];

function mkdir(...parts: string[]): string {
  const dir = path.join(tmp, ...parts);
  fs.mkdirSync(dir, { recursive: true });
  return fs.realpathSync(dir);
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cdu-details-'));
  home = mkdir('home');
  cwds = [];
  cache = openCacheStore({ userDataDir: path.join(tmp, 'userData') });
  settings = createSettingsService({ cache, home, readClaudeCwds: async () => cwds });
  registry = new ScanRegistry();
  gateway = fakeGateway();
  registerDetailsHandlers(gateway, { registry, settings });
});

afterEach(() => {
  cache.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('worktree:details and docker:details', () => {
  it('resolves ids from the registry', async () => {
    const item = worktree('/r/a');
    registry.replace([
      {
        kind: 'worktree',
        itemId: item.itemId,
        realpath: '/r/a',
        repoCommonDir: '/r/a/.git',
        fingerprint: 'fp',
        item,
      },
      {
        kind: 'docker',
        itemId: volume.itemId,
        dockerKind: 'volume',
        dockerId: 'pgdata',
        fingerprint: 'pgdata:x',
        item: volume,
      },
    ]);
    const details = await gateway.call('worktree:details', item.itemId);
    expect(details.item).toEqual(item);
    expect(details.tree?.name).toBe('repo');
    expect(details.tree?.sizeBytes).toBe(1000);
    const docker = await gateway.call('docker:details', volume.itemId);
    expect(docker).toEqual({ item: volume, usedBy: ['web', 'db'] });
  });

  it('returns NOT_FOUND for unknown ids and for an id of the wrong kind', async () => {
    registry.replace([
      {
        kind: 'docker',
        itemId: volume.itemId,
        dockerKind: 'volume',
        dockerId: 'pgdata',
        fingerprint: 'f',
        item: volume,
      },
    ]);
    const attempts = [
      gateway.call('worktree:details', 'wt:/nope'),
      gateway.call('worktree:details', volume.itemId),
      gateway.call('docker:details', 'dk:volume:missing'),
      gateway.call('docker:details', 'wt:/r/a'),
    ];
    for (const attempt of attempts) {
      const err = await attempt.catch((e: unknown) => e);
      expect(err).toBeInstanceOf(IpcError);
      expect((err as IpcError).code).toBe('NOT_FOUND');
    }
  });

  it('builds the size tree from the breakdown and is null while the size is unknown', () => {
    const tree = buildSizeTree(worktree('/r/a'));
    expect(tree).toEqual({
      name: 'repo',
      sizeBytes: 1000,
      children: [
        { name: 'src', sizeBytes: 300, children: [{ name: 'lib', sizeBytes: 200 }] },
        { name: 'docs', sizeBytes: 50 },
      ],
    });
    expect(buildSizeTree(worktree('/r/a', { sizeBytes: null }))).toBeNull();
  });

  it('sums every child for an unmeasured folder, not only the 200 displayed', () => {
    const many = Array.from({ length: 250 }, (_, i) => ({
      path: `big/d${String(i).padStart(3, '0')}`,
      sizeBytes: 10,
    }));
    const tree = buildSizeTree(worktree('/r/a', { sizeBytes: 100, breakdown: many }));
    const big = tree?.children?.find((child) => child.name === 'big');
    expect(big?.children).toHaveLength(200);
    expect(big?.sizeBytes).toBe(2500);
    expect(tree?.sizeBytes).toBe(2500);
  });
});

describe('settings:get and settings:set', () => {
  it('returns defaults with suggestedRoots built from Claude project repos only', async () => {
    mkdir('home', 'Documents', '_dev'); // no longer suggested just because it exists
    const repo = mkdir('work', 'app');
    fs.mkdirSync(path.join(repo, '.git'));
    const nested = mkdir('work', 'app', 'packages', 'ui');
    const notRepo = mkdir('work', 'scratch');
    cwds = [nested, notRepo, path.join(tmp, 'gone'), 'relative/path'];

    const view = await gateway.call('settings:get');
    expect(view).toMatchObject({ ...DEFAULT_SETTINGS });
    expect(view.suggestedRoots).toEqual([repo]);
  });

  it('suggests the shared parent folder when two or more repos sit side by side', async () => {
    const dev = mkdir('home', 'code');
    const a = mkdir('home', 'code', 'a');
    const b = mkdir('home', 'code', 'b');
    const deep = mkdir('home', 'code', 'group', 'c');
    for (const r of [a, b, deep]) fs.mkdirSync(path.join(r, '.git'));
    cwds = [a, b, deep];
    expect((await gateway.call('settings:get')).suggestedRoots).toEqual([dev]);
  });

  it('suggests nothing when there are no Claude projects', async () => {
    mkdir('home', 'Documents', '_dev');
    expect((await gateway.call('settings:get')).suggestedRoots).toEqual([]);
  });

  it('stores realpaths of existing absolute directories and returns them', async () => {
    const root = mkdir('code');
    const link = path.join(tmp, 'code-link');
    fs.symlinkSync(root, link);
    const view = await gateway.call('settings:set', { devRoots: [link], staleDays: 30 });
    expect(view.devRoots).toEqual([root]);
    expect(view.staleDays).toBe(30);
    expect((await gateway.call('settings:get')).devRoots).toEqual([root]);
    // A new service over the same database sees the stored settings.
    const again = createSettingsService({ cache, home, readClaudeCwds: async () => [] });
    expect(again.get()).toMatchObject({ devRoots: [root], staleDays: 30 });
  });

  it('rejects relative, nonexistent and non-directory roots and keeps what was stored', async () => {
    const good = mkdir('good');
    await gateway.call('settings:set', { devRoots: [good] });
    const file = path.join(tmp, 'file.txt');
    fs.writeFileSync(file, 'x');

    const bad = [
      ['relative/dir'],
      [path.join(tmp, 'missing')],
      [file],
      [good, path.join(tmp, 'missing')],
    ];
    for (const devRoots of bad) {
      const err = await gateway.call('settings:set', { devRoots }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(IpcError);
      expect((err as IpcError).code).toBe('VALIDATION_FAILED');
    }
    const addedErr = await gateway
      .call('settings:set', { addedPaths: [file] })
      .catch((e: unknown) => e);
    expect((addedErr as IpcError).code).toBe('VALIDATION_FAILED');
    expect(settings.get().devRoots).toEqual([good]);
  });

  it('strict-parses the patch', async () => {
    const err = await settings.set({ devRoots: [], extra: true }).catch((e: unknown) => e);
    expect((err as IpcError).code).toBe('VALIDATION_FAILED');
    const err2 = await settings.set({ staleDays: 0 }).catch((e: unknown) => e);
    expect((err2 as IpcError).code).toBe('VALIDATION_FAILED');
  });

  it('falls back to defaults for a damaged stored value', () => {
    cache.setSetting('settings', '{not json');
    expect(settings.get()).toEqual(DEFAULT_SETTINGS);
    cache.setSetting('settings', JSON.stringify({ staleDays: -5 }));
    expect(settings.get()).toEqual(DEFAULT_SETTINGS);
  });
});

describe('scan handlers', () => {
  it('delegates scan:start, scan:cancel and scan:current to the service', async () => {
    const calls: unknown[] = [];
    const service: ScanService = {
      start: (args) => {
        calls.push(args);
        return { status: 'started' };
      },
      cancel: () => true,
      current: () => ({ running: true, progress: null, result: null }),
      isScanning: () => true,
      onScanCompleted: () => () => undefined,
      applyCleanupResult: () => undefined,
    };
    registerScanHandlers(gateway, service);
    expect(await gateway.call('scan:start', { force: true })).toEqual({ status: 'started' });
    expect(calls).toEqual([{ force: true }]);
    expect(await gateway.call('scan:cancel')).toEqual({ cancelled: true });
    expect(await gateway.call('scan:current')).toEqual({
      running: true,
      progress: null,
      result: null,
    });
  });
});
