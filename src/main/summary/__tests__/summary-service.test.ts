import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IPC_INVOKE, type DockerItem, type WorktreeItem } from '@shared/contracts';
import type { AgentCallOptions, AuthState, SummaryAgent } from '../../agent/agent-host-client';
import type { SummaryRow } from '../../cache/cache-store';
import { checkSummaryRoot, type SummaryRootCheck } from '@node/git/summary-root';
import { IpcError } from '../../ipc/gateway';
import { registerSummaryHandlers } from '../../ipc/summary-handlers';
import { ScanRegistry, type RegisteredItem } from '../../scan/scan-registry';
import { createSummaryService, type SummaryService } from '../summary-service';

const SAFETY: WorktreeItem['safety'] = {
  removable: false,
  needsOverride: false,
  needsTypedConfirm: false,
  verdict: 'Keep',
  tile: 'unknown',
  reasons: [],
};

function worktreeItem(realpath: string, headSha: string): WorktreeItem {
  return {
    itemId: `wt:${realpath}`,
    path: realpath,
    repo: 'repo',
    branch: 'main',
    headSha,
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
    breakdown: [],
    buildDirs: [],
    safety: SAFETY,
    ahead: null,
    behind: null,
  };
}

function wt(realpath: string, headSha: string): RegisteredItem {
  const item = worktreeItem(realpath, headSha);
  return {
    kind: 'worktree',
    itemId: item.itemId,
    realpath,
    repoCommonDir: `${realpath}/.git`,
    fingerprint: headSha,
    item,
  };
}

const dockerItem: DockerItem = {
  itemId: 'dk:volume:pgdata',
  dockerKind: 'volume',
  dockerId: 'pgdata',
  name: 'pgdata',
  sizeBytes: 10,
  inUse: false,
  createdAt: '2026-01-01T00:00:00Z',
  meta: {},
  safety: SAFETY,
};
const dk: RegisteredItem = {
  kind: 'docker',
  itemId: dockerItem.itemId,
  dockerKind: 'volume',
  dockerId: 'pgdata',
  fingerprint: 'pgdata:2026-01-01T00:00:00Z',
  item: dockerItem,
};

interface Job {
  entry: string;
  resolve(): void;
  reject(err: Error): void;
  signal: AbortSignal | undefined;
}

function makeAgent(options: { auth?: AuthState; manual?: boolean } = {}) {
  let auth: AuthState = options.auth ?? 'signed_in';
  const jobs: Job[] = [];
  let active = 0;
  let maxActive = 0;
  const calls = { auth: 0, worktree: 0, docker: 0 };
  const run = (entry: string, callOptions?: AgentCallOptions) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    return new Promise<{ oneLine: string; full: string }>((resolve, reject) => {
      const finish = () => {
        active -= 1;
      };
      const job: Job = {
        entry,
        signal: callOptions?.signal,
        resolve: () => {
          finish();
          resolve({ oneLine: `one ${entry}`, full: `full ${entry}` });
        },
        reject: (err) => {
          finish();
          reject(err);
        },
      };
      if (options.manual === true) jobs.push(job);
      else job.resolve();
    });
  };
  const agent: SummaryAgent = {
    authStatus: () => {
      calls.auth += 1;
      return Promise.resolve(auth);
    },
    summarizeWorktree: (item, callOptions) => {
      calls.worktree += 1;
      return run(item.itemId, callOptions);
    },
    summarizeDocker: (item, callOptions) => {
      calls.docker += 1;
      return run(item.itemId, callOptions);
    },
  };
  return {
    agent,
    jobs,
    calls,
    setAuth: (next: AuthState) => {
      auth = next;
    },
    get maxActive() {
      return maxActive;
    },
  };
}

function makeCache() {
  const rows = new Map<string, SummaryRow>();
  return {
    rows,
    cache: {
      getSummary: (itemId: string, fingerprint: string) => rows.get(`${itemId}|${fingerprint}`),
      putSummary: (row: SummaryRow) => {
        rows.set(`${row.itemId}|${row.fingerprint}`, row);
      },
    },
  };
}

let clock: number;
let registry: ScanRegistry;
let autoGenerate: boolean;

function build(
  agent: SummaryAgent,
  extra: {
    jobTimeoutMs?: number;
    concurrency?: number;
    checkWorktreeRoot?: (item: WorktreeItem) => Promise<SummaryRootCheck>;
  } = {},
) {
  const store = makeCache();
  const service: SummaryService = createSummaryService({
    registry,
    cache: store.cache,
    settings: { get: () => ({ summaryAutoGenerate: autoGenerate }) },
    agent,
    now: () => clock,
    // The fixture paths are not on disk; the real check has its own tests below.
    checkWorktreeRoot: () => Promise.resolve({ ok: true }),
    ...extra,
  });
  return { service, store };
}

/** Lets queued promise callbacks run without advancing fake timers. */
async function flush(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
}

beforeEach(() => {
  vi.useFakeTimers();
  clock = 1_000_000;
  autoGenerate = true;
  registry = new ScanRegistry();
  registry.replace([wt('/r/a', 'sha1'), dk]);
});
afterEach(() => {
  vi.useRealTimers();
});

describe('summary:get', () => {
  it('generates once, then serves the same fingerprint from the cache with no agent call', async () => {
    const fake = makeAgent();
    const { service } = build(fake.agent);
    const first = await service.get('wt:/r/a');
    expect(first).toMatchObject({
      state: 'ready',
      oneLine: 'one wt:/r/a',
      fingerprint: 'sha1',
      headSha: 'sha1',
      generatedAt: clock,
    });
    expect(fake.calls.worktree).toBe(1);

    clock += 10 * 24 * 3600 * 1000; // age does not matter
    const second = await service.get('wt:/r/a');
    expect(second).toMatchObject({ state: 'ready', generatedAt: 1_000_000 });
    expect(fake.calls.worktree).toBe(1);
    expect(fake.calls.auth).toBe(1);
  });

  it('serves a cached row even when auto-generation is off or the user is signed out', async () => {
    const fake = makeAgent({ auth: 'signed_out' });
    const { service, store } = build(fake.agent);
    store.cache.putSummary({
      itemId: 'wt:/r/a',
      fingerprint: 'sha1',
      oneLine: 'old',
      full: 'old full',
      generatedAt: 5,
    });
    autoGenerate = false;
    expect(await service.get('wt:/r/a')).toMatchObject({ state: 'ready', oneLine: 'old' });
    expect(fake.calls).toEqual({ auth: 0, worktree: 0, docker: 0 });
  });

  it('regenerates exactly once after a HEAD change', async () => {
    const fake = makeAgent();
    const { service } = build(fake.agent);
    await service.get('wt:/r/a');
    registry.replace([wt('/r/a', 'sha2'), dk]);
    const next = await service.get('wt:/r/a');
    expect(next).toMatchObject({ state: 'ready', fingerprint: 'sha2', headSha: 'sha2' });
    await service.get('wt:/r/a');
    expect(fake.calls.worktree).toBe(2);
  });

  it('runs one generation for 5 concurrent calls on one key', async () => {
    const fake = makeAgent({ manual: true });
    const { service } = build(fake.agent);
    const results = Array.from({ length: 5 }, () => service.get('wt:/r/a'));
    await flush();
    expect(fake.jobs).toHaveLength(1);
    fake.jobs[0]?.resolve();
    const states = await Promise.all(results);
    expect(states.every((s) => s.state === 'ready')).toBe(true);
    expect(fake.calls.worktree).toBe(1);
  });

  it('never runs more than 2 generations at once under 10 requests', async () => {
    registry.replace(Array.from({ length: 10 }, (_, i) => wt(`/r/${i}`, `sha${i}`)));
    const fake = makeAgent({ manual: true });
    const { service } = build(fake.agent);
    const results = Array.from({ length: 10 }, (_, i) => service.get(`wt:/r/${i}`));
    await flush();
    expect(fake.jobs).toHaveLength(2);
    let done = 0;
    while (done < 10) {
      const job = fake.jobs[done];
      if (job === undefined) throw new Error('queue stalled');
      job.resolve();
      done += 1;
      await flush();
    }
    const states = await Promise.all(results);
    expect(states.every((s) => s.state === 'ready')).toBe(true);
    expect(fake.maxActive).toBe(2);
    expect(fake.calls.worktree).toBe(10);
  });

  it('fails a job past its timeout, aborts it and negative-caches the failure', async () => {
    const fake = makeAgent({ manual: true });
    const { service } = build(fake.agent, { jobTimeoutMs: 5_000 });
    const pending = service.get('wt:/r/a');
    await flush();
    expect(fake.jobs).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await pending).toEqual({ state: 'unavailable', reason: 'failed' });
    expect(fake.jobs[0]?.signal?.aborted).toBe(true);

    // Short negative cache: no new agent call while it lasts.
    expect(await service.get('wt:/r/a')).toEqual({ state: 'unavailable', reason: 'failed' });
    expect(fake.calls.worktree).toBe(1);

    // After the TTL the item is tried again.
    clock += 31_000;
    const retry = service.get('wt:/r/a');
    await flush();
    expect(fake.calls.worktree).toBe(2);
    fake.jobs[1]?.resolve();
    expect((await retry).state).toBe('ready');
  });

  it('frees the slot of a timed-out job for the next one', async () => {
    registry.replace([wt('/r/a', 's1'), wt('/r/b', 's2'), wt('/r/c', 's3')]);
    const fake = makeAgent({ manual: true });
    const { service } = build(fake.agent, { jobTimeoutMs: 1_000, concurrency: 1 });
    const a = service.get('wt:/r/a');
    const b = service.get('wt:/r/b');
    await flush();
    expect(fake.jobs).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await a).toMatchObject({ state: 'unavailable' });
    expect(fake.jobs).toHaveLength(2);
    fake.jobs[1]?.resolve();
    expect((await b).state).toBe('ready');
  });

  it('returns unavailable/disabled with no agent call when auto-generation is off', async () => {
    autoGenerate = false;
    const fake = makeAgent();
    const { service } = build(fake.agent);
    expect(await service.get('wt:/r/a')).toEqual({ state: 'unavailable', reason: 'disabled' });
    expect(fake.calls).toEqual({ auth: 0, worktree: 0, docker: 0 });
  });

  it('returns unavailable/auth_required without generating when signed out', async () => {
    const fake = makeAgent({ auth: 'signed_out' });
    const { service } = build(fake.agent);
    expect(await service.get('wt:/r/a')).toEqual({ state: 'unavailable', reason: 'auth_required' });
    expect(fake.calls.worktree).toBe(0);
  });

  it('returns unavailable/agent_unavailable when the agent cannot answer', async () => {
    const { agent } = makeAgent();
    const broken: SummaryAgent = {
      ...agent,
      authStatus: () => Promise.reject(new IpcError('AGENT_UNAVAILABLE', 'down')),
    };
    const { service } = build(broken);
    expect(await service.get('wt:/r/a')).toEqual({
      state: 'unavailable',
      reason: 'agent_unavailable',
    });
  });

  it('maps an agent crash during generation to agent_unavailable', async () => {
    const { agent } = makeAgent();
    const crashing: SummaryAgent = {
      ...agent,
      summarizeWorktree: () => Promise.reject(new IpcError('AGENT_UNAVAILABLE', 'crashed')),
    };
    const { service } = build(crashing);
    expect(await service.get('wt:/r/a')).toEqual({
      state: 'unavailable',
      reason: 'agent_unavailable',
    });
  });

  it('uses the Docker session for Docker items, with a null headSha', async () => {
    const fake = makeAgent();
    const { service } = build(fake.agent);
    expect(await service.get(dk.itemId)).toMatchObject({
      state: 'ready',
      headSha: null,
      fingerprint: dk.fingerprint,
    });
    expect(fake.calls).toMatchObject({ docker: 1, worktree: 0 });
  });

  it('throws NOT_FOUND for an id the registry does not know', async () => {
    const { service } = build(makeAgent().agent);
    await expect(service.get('wt:/nope')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

describe('summary:regenerate', () => {
  it('forces a generation over a cached row and a negative-cache entry', async () => {
    const fake = makeAgent();
    const { service, store } = build(fake.agent);
    await service.get('wt:/r/a');
    const forced = await service.regenerate('wt:/r/a');
    expect(forced.state).toBe('ready');
    expect(fake.calls.worktree).toBe(2);
    expect(store.rows.size).toBe(1);
  });

  it('works while auto-generation is off (explicit user action) but needs sign-in', async () => {
    autoGenerate = false;
    const fake = makeAgent();
    const { service } = build(fake.agent);
    expect((await service.regenerate('wt:/r/a')).state).toBe('ready');
    fake.setAuth('signed_out');
    clock += 60_000;
    expect(await service.regenerate('wt:/r/a')).toEqual({
      state: 'unavailable',
      reason: 'auth_required',
    });
  });
});

describe('auth:status', () => {
  it('is proxied to the agent and cached briefly', async () => {
    const fake = makeAgent();
    const { service } = build(fake.agent);
    expect(await service.authStatus()).toEqual({ state: 'signed_in' });
    await service.authStatus();
    expect(fake.calls.auth).toBe(1);
    clock += 11_000;
    fake.setAuth('signed_out');
    expect(await service.authStatus()).toEqual({ state: 'signed_out' });
    expect(fake.calls.auth).toBe(2);
  });

  it('reports unavailable (not an error) when the agent is down', async () => {
    const { agent } = makeAgent();
    const { service } = build({
      ...agent,
      authStatus: () => Promise.reject(new IpcError('AGENT_UNAVAILABLE', 'down')),
    });
    expect(await service.authStatus()).toEqual({ state: 'unavailable' });
  });
});

describe('summary root check (security: untrusted worktree list)', () => {
  let base = '';

  beforeEach(async () => {
    vi.useRealTimers();
    base = await realpath(await mkdtemp(path.join(tmpdir(), 'cdu-summary-root-')));
  });

  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });

  function entryAt(dir: string, flags: Partial<WorktreeItem['flags']> = {}): RegisteredItem {
    const entry = wt(dir, 'sha-root');
    if (entry.kind !== 'worktree') throw new Error('unreachable');
    entry.item = { ...entry.item, flags: { ...entry.item.flags, ...flags } };
    return entry;
  }

  it.each([
    ['missing', { missing: true }],
    ['prunable', { prunable: true }],
  ] as const)('refuses a %s worktree before any agent call', async (_name, flags) => {
    const dir = path.join(base, 'wt');
    await mkdir(dir);
    await writeFile(path.join(dir, '.git'), 'gitdir: /somewhere\n');
    registry.replace([entryAt(dir, flags)]);
    const fake = makeAgent();
    const { service } = build(fake.agent, { checkWorktreeRoot: checkSummaryRoot });
    expect(await service.get(`wt:${dir}`)).toEqual({
      state: 'unavailable',
      reason: 'not_summarizable',
    });
    expect(await service.regenerate(`wt:${dir}`)).toEqual({
      state: 'unavailable',
      reason: 'not_summarizable',
    });
    expect(fake.calls.worktree).toBe(0);
    expect(fake.calls.auth).toBe(0);
  });

  it('refuses a "worktree" with no .git of its own (e.g. a listed ~/.aws)', async () => {
    const dir = path.join(base, '.aws');
    await mkdir(dir);
    await writeFile(path.join(dir, 'credentials'), 'aws_secret_access_key=x\n');
    registry.replace([entryAt(dir)]);
    const fake = makeAgent();
    const { service } = build(fake.agent, { checkWorktreeRoot: checkSummaryRoot });
    expect(await service.get(`wt:${dir}`)).toMatchObject({ reason: 'not_summarizable' });
    expect(fake.calls.worktree).toBe(0);
  });

  it('generates for a linked worktree with a .git file', async () => {
    const dir = path.join(base, 'linked');
    await mkdir(dir);
    await writeFile(path.join(dir, '.git'), 'gitdir: /somewhere\n');
    registry.replace([entryAt(dir)]);
    const fake = makeAgent();
    const { service } = build(fake.agent, { checkWorktreeRoot: checkSummaryRoot });
    expect(await service.get(`wt:${dir}`)).toMatchObject({ state: 'ready' });
    expect(fake.calls.worktree).toBe(1);
  });

  it('checkSummaryRoot: primary needs a .git dir or file, linked a .git file, never a symlink', async () => {
    const primary = path.join(base, 'primary');
    await mkdir(path.join(primary, '.git'), { recursive: true });
    expect(
      await checkSummaryRoot(entryAt(primary, { primary: true }).item as WorktreeItem),
    ).toEqual({
      ok: true,
    });
    // A linked worktree whose .git is a directory is not what git creates.
    expect((await checkSummaryRoot(entryAt(primary).item as WorktreeItem)).ok).toBe(false);

    const linked = path.join(base, 'via-link');
    await mkdir(linked);
    await symlink(path.join(primary, '.git'), path.join(linked, '.git'));
    expect(
      (await checkSummaryRoot(entryAt(linked, { primary: true }).item as WorktreeItem)).ok,
    ).toBe(false);

    expect((await checkSummaryRoot(entryAt(path.join(base, 'nope')).item as WorktreeItem)).ok).toBe(
      false,
    );
    expect((await checkSummaryRoot(entryAt('relative/path').item as WorktreeItem)).ok).toBe(false);
  });
});

describe('registerSummaryHandlers', () => {
  it('registers the three channels against the contract', async () => {
    const handlers = new Map<string, (args: never) => unknown>();
    registerSummaryHandlers(
      {
        registerHandler: (channel, handler) => {
          if (!Object.hasOwn(IPC_INVOKE, channel)) throw new Error(`unknown ${channel}`);
          handlers.set(channel, handler as (args: never) => unknown);
        },
      },
      { summary: build(makeAgent().agent).service },
    );
    expect([...handlers.keys()].sort()).toEqual([
      'auth:status',
      'summary:get',
      'summary:regenerate',
    ]);
    const state = await handlers.get('summary:get')?.('wt:/r/a' as never);
    expect(IPC_INVOKE['summary:get'].result.safeParse(state).success).toBe(true);
    expect(
      IPC_INVOKE['auth:status'].result.safeParse(
        await handlers.get('auth:status')?.(undefined as never),
      ).success,
    ).toBe(true);
  });
});
