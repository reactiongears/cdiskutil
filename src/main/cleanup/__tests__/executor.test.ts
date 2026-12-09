// The cleanup executor against real git fixtures and a fake docker CLI.
//
// node:child_process and node:fs/promises are mocked at module level: execFile is a spy that
// passes git through to the real binary and answers docker from an in-memory fake, and rm /
// unlink / rmdir are pass-through spies. Every mutating spawn is classified with the same
// matcher the gate uses, so "zero mutating calls" means zero, whatever path a call came from.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, rm, rmdir, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { evaluateSafety } from '@lib/safety/evaluate-safety';
import {
  makeWorktreeId,
  type CleanupAction,
  type CleanupPlan,
  type CleanupProgress,
  type CleanupRunResult,
  type ExecResult,
  type WorktreeItem,
} from '@shared/contracts';
import { GIT_PREFIX_FLAGS } from '@node/exec/command-policy';
import {
  readRepoWorktrees,
  toFreshStatus,
  type RepoWorktreeState,
} from '@node/git/read-worktree-state';
import { GitFixture } from '../../../../tests/fixtures/git-fixture';
import type { AuditEntry } from '../../cache/cache-store';
import {
  cleanupEventSink,
  installQuitGuard,
  registerCleanupHandlers,
} from '../../ipc/cleanup-handlers';
import { createOperationLock, type OperationLock } from '../../operation-lock';
import { createConfirmationService, type ConfirmationService } from '../../plan/confirmation';
import {
  createBuildDirLister,
  createPlanRegistry,
  type PlanRegistry,
} from '../../plan/plan-registry';
import {
  CONTAINER_ID,
  CTX,
  dockerEntry,
  errorCode,
  FakeScan,
  IMAGE_ID,
} from '../../plan/__tests__/fixtures';
import {
  ScanRegistry,
  type RegisteredItem,
  type RegisteredWorktree,
} from '../../scan/scan-registry';
import type { CleanupScanUpdate } from '../../scan/scan-service';
import {
  createCleanupExecutor,
  summarizeStderr,
  withBuildDirsCleared,
  type CleanupExecutor,
} from '../executor';
import { matchMutatingArgv } from '../run-mutating';

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, execFile: vi.fn(actual.execFile) };
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    rm: vi.fn(actual.rm),
    unlink: vi.fn(actual.unlink),
    rmdir: vi.fn(actual.rmdir),
  };
});

/** Policy drift seam: when on, a removable Docker verdict also asks for an override. */
const drift = vi.hoisted(() => ({ dockerNeedsOverride: false }));

vi.mock('@lib/safety/evaluate-safety', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@lib/safety/evaluate-safety')>();
  return {
    ...actual,
    evaluateSafety: (...args: Parameters<typeof actual.evaluateSafety>) => {
      const out = actual.evaluateSafety(...args);
      return drift.dockerNeedsOverride && args[1].kind === 'docker' && out.removable
        ? { ...out, needsOverride: true }
        : out;
    },
  };
});

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const actualCp = await vi.importActual<typeof import('node:child_process')>('node:child_process');
const execFileMock = vi.mocked(execFile);
const fsDeleteSpies = [rm, unlink, rmdir].map((fn) => vi.mocked(fn));

const DOCKER = '/fake/bin/docker';
const DAEMON = 'daemon-1';
const CREATED = '2026-01-01T00:00:00Z';

type ExecCallback = (err: Error | null, stdout: string, stderr: string) => void;

interface Spawn {
  file: string;
  args: string[];
  opts: Record<string, unknown>;
}

const spawns: Spawn[] = [];

/** The tool argv as the gate sees it: git loses the hardened prefix flags. */
function toolArgv(s: Spawn): string[] {
  const tool = path.basename(s.file);
  return [tool, ...(tool === 'git' ? s.args.slice(GIT_PREFIX_FLAGS.length) : s.args)];
}

function isMutating(s: Spawn): boolean {
  try {
    matchMutatingArgv(toolArgv(s), s.args[1]);
    return true;
  } catch {
    return false;
  }
}

function mutations(): string[][] {
  return spawns.filter(isMutating).map(toolArgv);
}

function fsDeletes(): number {
  return fsDeleteSpies.reduce((n, spy) => n + spy.mock.calls.length, 0);
}

// ---------------------------------------------------------------------------------------
// Fake docker CLI

interface FakeObject {
  created: string;
  status?: string;
}

class FakeDocker {
  activeContext = CTX;
  host = 'unix:///var/run/docker.sock';
  daemonId = DAEMON;
  readonly objects = new Map<string, FakeObject>();
  /** `ps --filter <filter>` -> container ids. */
  readonly users = new Map<string, string[]>();
  /** dockerId -> stderr of a failing rm. */
  readonly rmFail = new Map<string, string>();
  /** Runs synchronously when a mutating command arrives, before it answers. */
  onMutation: ((argv: string[]) => void) | null = null;
  rmDelayMs = 0;

  add(kind: string, id: string, obj: Partial<FakeObject> = {}): void {
    this.objects.set(`${kind}:${id}`, { created: CREATED, ...obj });
  }

  handle(args: string[], cb: ExecCallback): void {
    const reply = (code: number, stdout: string, stderr = '', delay = 0): void => {
      const err = code === 0 ? null : Object.assign(new Error(`exit ${code}`), { code });
      setTimeout(() => cb(err, stdout, stderr), delay);
    };
    const rest = args[0] === '--context' ? args.slice(2) : args;
    if (args[0] === '--context' && args[1] !== this.activeContext) {
      return reply(1, '', `context "${args[1]}" does not exist`);
    }
    const key = rest.slice(0, 2).join(' ');

    if (key === 'context inspect') {
      return reply(
        0,
        JSON.stringify([{ Name: this.activeContext, Endpoints: { docker: { Host: this.host } } }]),
      );
    }
    if (rest[0] === 'info') return reply(0, `${this.daemonId}\n`);
    if (rest[0] === 'inspect') {
      const kind = rest[2] as string;
      const id = rest[4] as string;
      const obj = this.objects.get(`${kind}:${id}`);
      if (obj === undefined) return reply(1, '[]\n', `Error: No such object: ${id}`);
      const rec =
        kind === 'volume'
          ? { Name: id, CreatedAt: obj.created, Driver: 'local' }
          : {
              Id: kind === 'image' ? `sha256:${id}` : id,
              Created: obj.created,
              State: { Status: obj.status ?? 'exited', Running: obj.status === 'running' },
            };
      return reply(0, JSON.stringify([rec]));
    }
    if (rest[0] === 'ps') {
      const filter = rest[rest.indexOf('--filter') + 1] as string;
      return reply(0, (this.users.get(filter) ?? []).map((id) => `${id}\n`).join(''));
    }

    // Mutations.
    this.onMutation?.(args);
    if (key === 'builder prune') {
      return reply(0, 'Deleted build cache objects:\nabc\n\nTotal reclaimed space: 1.5GB\n');
    }
    if (key === 'image prune') return reply(0, 'Total reclaimed space: 2kB\n');
    if (rest[1] === 'rm') {
      const id = rest[3] as string;
      const fail = this.rmFail.get(id);
      if (fail !== undefined) return reply(1, '', fail, this.rmDelayMs);
      const existed = this.objects.delete(`${rest[0]}:${id}`);
      return existed
        ? reply(0, `${id}\n`, '', this.rmDelayMs)
        : reply(1, '', `Error: No such ${rest[0]}: ${id}`, this.rmDelayMs);
    }
    return reply(1, '', 'unexpected docker call');
  }
}

let docker: FakeDocker;

beforeEach(() => {
  drift.dockerNeedsOverride = false;
  spawns.length = 0;
  docker = new FakeDocker();
  execFileMock.mockImplementation(((
    file: string,
    args: string[],
    opts: Record<string, unknown>,
    cb: ExecCallback,
  ) => {
    spawns.push({ file, args: [...args], opts });
    if (path.basename(file) === 'docker') {
      docker.handle(args, cb);
      return {};
    }
    return actualCp.execFile(file, args, opts as never, cb as never);
  }) as unknown as typeof execFile);
  for (const spy of fsDeleteSpies) spy.mockClear();
});

// ---------------------------------------------------------------------------------------
// System under test: real lock, plan registry, confirmation service and executor

interface System {
  registry: ScanRegistry;
  lock: OperationLock;
  scan: FakeScan;
  plans: PlanRegistry;
  confirmations: ConfirmationService;
  executor: CleanupExecutor;
  audit: AuditEntry[];
  cache: {
    appendAudit: (entry: AuditEntry) => number;
    invalidateWorktreeScans: ReturnType<typeof vi.fn>;
    invalidateDockerItems: ReturnType<typeof vi.fn>;
  };
  progress: CleanupProgress[];
  emitted: CleanupRunResult[];
  scanUpdates: CleanupScanUpdate[];
  clock: { now: number };
}

function makeSystem(
  entries: readonly RegisteredItem[],
  opts: { gitPath?: string | null; volumesRoot?: string } = {},
): System {
  const registry = new ScanRegistry();
  registry.replace(entries);
  const lock = createOperationLock();
  const scan = new FakeScan();
  const clock = { now: Date.now() };
  const gitPath = opts.gitPath ?? null;
  const plans = createPlanRegistry({
    registry,
    lock,
    scan,
    readDockerReclaimable: async () => ({ builderCacheBytes: 5_000, imagesBytes: 7_000 }),
    listBuildDirCandidates: createBuildDirLister({ getGitPath: () => gitPath }),
    now: () => clock.now,
  });
  const confirmations = createConfirmationService(plans, { now: () => clock.now });
  const audit: AuditEntry[] = [];
  const cache = {
    appendAudit: (entry: AuditEntry) => audit.push(entry),
    invalidateWorktreeScans: vi.fn(),
    invalidateDockerItems: vi.fn(),
  };
  const progress: CleanupProgress[] = [];
  const emitted: CleanupRunResult[] = [];
  const scanUpdates: CleanupScanUpdate[] = [];
  const executor = createCleanupExecutor({
    lock,
    confirmations,
    plans,
    registry,
    cache: {
      appendAudit: (entry) => cache.appendAudit(entry),
      invalidateWorktreeScans: (ids) => cache.invalidateWorktreeScans(ids),
      invalidateDockerItems: (keys) => cache.invalidateDockerItems(keys),
    },
    getToolPaths: () => ({ gitPath, dockerPath: DOCKER }),
    getSettings: () => ({ staleDays: 14 }),
    getPinnedDaemon: () => scan.docker,
    emitProgress: (p) => progress.push(p),
    emitResult: (r) => emitted.push(r),
    applyToScan: (u) => scanUpdates.push(u),
    ...(opts.volumesRoot === undefined ? {} : { volumesRoot: opts.volumesRoot }),
  });
  return {
    registry,
    lock,
    scan,
    plans,
    confirmations,
    executor,
    audit,
    cache,
    progress,
    emitted,
    scanUpdates,
    clock,
  };
}

async function planAndConfirm(
  sys: System,
  itemIds: string[],
  action: CleanupAction = 'remove',
  controls: { overrides?: string[]; typed?: Record<string, string> } = {},
): Promise<{ plan: CleanupPlan; token: string }> {
  const { planId } = await sys.plans.create({ itemIds, action });
  const plan = sys.plans.get(planId);
  const { confirmationToken } = sys.confirmations.confirm({
    planId,
    planHash: plan.planHash,
    overrides: controls.overrides ?? [],
    typedConfirms: controls.typed ?? {},
  });
  return { plan, token: confirmationToken };
}

async function execute(sys: System, plan: CleanupPlan, token: string): Promise<CleanupRunResult> {
  return sys.executor.execute({ planId: plan.planId, confirmationToken: token }).done;
}

function byId(run: CleanupRunResult): Map<string, ExecResult> {
  return new Map(run.results.map((r) => [r.itemId, r]));
}

function auditFor(sys: System, itemId: string): string[] {
  return sys.audit.filter((a) => a.itemId === itemId).map((a) => a.result);
}

// ---------------------------------------------------------------------------------------
// Real git fixtures

interface Repo {
  fx: GitFixture;
  repo: string;
}

const fixtures: GitFixture[] = [];

afterEach(async () => {
  await Promise.all(fixtures.splice(0).map((fx) => fx.cleanup()));
});

async function gitRepo(): Promise<Repo> {
  const fx = await GitFixture.create('cdu-exec-');
  fixtures.push(fx);
  const repo = await fx.repo('repo');
  await fx.bareOrigin(repo);
  return { fx, repo };
}

/** A linked worktree whose branch is merged into main (main is pushed by publish()). */
async function mergedWorktree({ fx, repo }: Repo, name: string): Promise<string> {
  const wt = fx.addWorktree(repo, name, name);
  await fx.commit(wt, `${name} work`, { [`${name}.txt`]: `${name}\n` });
  fx.git(repo, ['merge', '-q', '--no-ff', '-m', `merge ${name}`, name]);
  return wt;
}

/** A linked worktree squash-merged into main; `branch -d` refuses its branch. */
async function squashWorktree({ fx, repo }: Repo, name: string): Promise<string> {
  const wt = fx.addWorktree(repo, name, name);
  await fx.commit(wt, `${name} work`, { [`${name}.txt`]: `${name}\n` });
  fx.git(wt, ['push', '-q', 'origin', name]);
  fx.git(repo, ['merge', '-q', '--squash', name]);
  fx.git(repo, ['commit', '-q', '-m', `squash ${name}`]);
  return wt;
}

function publish({ fx, repo }: Repo): void {
  fx.git(repo, ['push', '-q', 'origin', 'main']);
}

async function scanRepo(
  { fx, repo }: Repo,
  volumesRoot?: string,
): Promise<{ state: RepoWorktreeState; entries: RegisteredWorktree[] }> {
  const state = await readRepoWorktrees(repo, {
    gitPath: fx.gitPath,
    staleDays: 14,
    ...(volumesRoot === undefined ? {} : { volumesRoot }),
  });
  const entries = state.worktrees.map((wt): RegisteredWorktree => {
    const itemId = makeWorktreeId(wt.realpath);
    const base: Omit<WorktreeItem, 'safety'> = {
      itemId,
      path: wt.path,
      repo: 'repo',
      branch: wt.branch,
      headSha: wt.headSha,
      flags: wt.flags,
      dirtyFileCount: wt.dirtyFileCount,
      operationInProgress: wt.operationInProgress,
      lastTouched: wt.lastTouched,
      lastTouchedSource: wt.lastTouchedSource,
      sizeBytes: 0,
      breakdown: [],
      buildDirs: [],
      ahead: wt.ahead,
      behind: wt.behind,
    };
    const safety = evaluateSafety(base, toFreshStatus(wt), 'remove');
    return {
      kind: 'worktree',
      itemId,
      realpath: wt.realpath,
      repoCommonDir: state.commonDir,
      fingerprint: wt.fingerprint,
      item: { ...base, safety },
    };
  });
  return { state, entries };
}

function idOf(wt: string): string {
  return makeWorktreeId(wt);
}

function worktreePaths({ fx, repo }: Repo): string[] {
  return fx
    .git(repo, ['worktree', 'list', '--porcelain'])
    .split('\n')
    .filter((l) => l.startsWith('worktree '))
    .map((l) => l.slice('worktree '.length));
}

// ---------------------------------------------------------------------------------------
// Consent boundary: token and lock

describe('consent boundary', () => {
  it('runs nothing mutating before a valid execute, nor for invalid, expired or reused tokens', async () => {
    const r = await gitRepo();
    const wt = await mergedWorktree(r, 'wt-merged');
    publish(r);
    const { entries } = await scanRepo(r);
    const sys = makeSystem(entries, { gitPath: r.fx.gitPath });
    const deletesBefore = fsDeletes();

    // Planned and confirmed: still nothing mutating.
    let { plan, token } = await planAndConfirm(sys, [idOf(wt)]);
    expect(plan.items[0]?.evaluation.removable).toBe(true);
    expect(mutations()).toEqual([]);

    // A wrong token burns the outstanding one and runs nothing.
    expect(
      await errorCode(() =>
        sys.executor.execute({ planId: plan.planId, confirmationToken: `${token}x` }),
      ),
    ).toBe('TOKEN_INVALID');
    expect(await errorCode(() => execute(sys, plan, token))).toBe('TOKEN_INVALID');

    // Expired.
    ({ plan, token } = await planAndConfirm(sys, [idOf(wt)]));
    sys.clock.now += 61_000;
    expect(await errorCode(() => execute(sys, plan, token))).toBe('TOKEN_INVALID');
    expect(mutations()).toEqual([]);
    expect(fsDeletes()).toBe(deletesBefore);
    expect(sys.lock.heldBy()).toBeNull();

    // Valid: exactly the confirmed command.
    ({ plan, token } = await planAndConfirm(sys, [idOf(wt)]));
    const run = await execute(sys, plan, token);
    expect(run.results).toEqual([expect.objectContaining({ itemId: idOf(wt), status: 'removed' })]);
    expect(mutations()).toEqual(plan.items.flatMap((i) => i.argv));
    expect(existsSync(wt)).toBe(false);

    // Reused.
    expect(await errorCode(() => execute(sys, plan, token))).toBe('TOKEN_INVALID');
    expect(mutations()).toHaveLength(1);
  });

  it('takes the lock before consuming the token: BUSY leaves the token usable', async () => {
    docker.add('volume', 'cache-vol');
    const sys = makeSystem([dockerEntry('volume', 'cache-vol')]);
    const { plan, token } = await planAndConfirm(sys, ['dk:volume:cache-vol']);

    const releaseScan = sys.lock.tryAcquire('scan');
    expect(await errorCode(() => execute(sys, plan, token))).toBe('BUSY');
    expect(sys.lock.heldBy()).toBe('scan');
    expect(mutations()).toEqual([]);
    releaseScan?.();

    const started = sys.executor.execute({ planId: plan.planId, confirmationToken: token });
    expect(sys.lock.heldBy()).toBe('cleanup');
    // A second execute while the run holds the lock is BUSY too.
    expect(await errorCode(() => execute(sys, plan, token))).toBe('BUSY');
    const run = await started.done;
    expect(run.results[0]?.status).toBe('removed');
    expect(sys.lock.heldBy()).toBeNull();
    expect(sys.emitted).toEqual([run]);
  });

  it('releases the lock when execute throws on a bad token', async () => {
    const sys = makeSystem([dockerEntry('volume', 'cache-vol')]);
    const { plan } = await planAndConfirm(sys, ['dk:volume:cache-vol']);
    expect(await errorCode(() => execute(sys, plan, 'not-the-token'))).toBe('TOKEN_INVALID');
    expect(sys.lock.heldBy()).toBeNull();
  });
});

// ---------------------------------------------------------------------------------------
// Worktrees

describe('worktree items', () => {
  it('blocks the primary checkout and a dirty item without its override, with zero exec calls', async () => {
    const r = await gitRepo();
    const merged = await mergedWorktree(r, 'wt-merged');
    publish(r);
    const dirty = r.fx.addWorktree(r.repo, 'wt-dirty', 'dirty');
    await writeFile(path.join(dirty, 'README.md'), 'changed\n');
    const { entries } = await scanRepo(r);
    const sys = makeSystem(entries, { gitPath: r.fx.gitPath });

    const { plan, token } = await planAndConfirm(sys, [idOf(r.repo), idOf(dirty), idOf(merged)]);
    const run = await execute(sys, plan, token);
    const res = byId(run);

    expect(res.get(idOf(r.repo))).toMatchObject({ status: 'skipped_blocked', reason: 'primary' });
    expect(res.get(idOf(dirty))).toMatchObject({
      status: 'skipped_blocked',
      reason: 'not_confirmed',
    });
    expect(res.get(idOf(merged))?.status).toBe('removed');
    // Only the merged worktree's command ran.
    expect(mutations()).toEqual([
      ['git', '-C', `${r.repo}/.git`, 'worktree', 'remove', '--', merged],
    ]);
    expect(existsSync(dirty)).toBe(true);
    expect(existsSync(r.repo)).toBe(true);

    // Audit: started + final for the command, one row per skipped item.
    expect(auditFor(sys, idOf(merged))).toEqual([`started run=${run.runId}`, 'exit=0']);
    expect(auditFor(sys, idOf(dirty))).toEqual(['skipped_blocked:not_confirmed']);
    expect(auditFor(sys, idOf(r.repo))).toEqual(['skipped_blocked:primary']);
    expect(sys.audit.every((a) => a.planId === plan.planId)).toBe(true);

    // The removed worktree left the registry and its cache row was invalidated.
    expect(sys.registry.has(idOf(merged))).toBe(false);
    expect(sys.registry.has(idOf(dirty))).toBe(true);
    expect(sys.cache.invalidateWorktreeScans).toHaveBeenCalledWith([idOf(merged)]);
    // ... and leaves the current scan result, once, after the run.
    expect(sys.scanUpdates).toEqual([{ removedItemIds: [idOf(merged)], updatedWorktrees: [] }]);
  });

  it('runs exactly the confirmed argv, with --force only from a token-bound override', async () => {
    const r = await gitRepo();
    publish(r);
    const dirty = r.fx.addWorktree(r.repo, 'wt-dirty', 'dirty');
    await writeFile(path.join(dirty, 'scratch.txt'), 'unsaved\n');
    const { entries } = await scanRepo(r);
    const sys = makeSystem(entries, { gitPath: r.fx.gitPath });

    const { plan, token } = await planAndConfirm(sys, [idOf(dirty)], 'remove', {
      overrides: [idOf(dirty)],
    });
    expect(plan.items[0]?.argv).toEqual([
      ['git', '-C', `${r.repo}/.git`, 'worktree', 'remove', '--force', '--', dirty],
    ]);
    const run = await execute(sys, plan, token);
    expect(run.results[0]?.status).toBe('removed');
    expect(mutations()).toEqual(plan.items[0]?.argv);
    expect(run.results[0]?.measuredFreedBytes).toBeGreaterThanOrEqual(0);
  });

  it('skips with skipped_changed and zero exec calls when a file changes after confirm', async () => {
    const r = await gitRepo();
    const wt = await mergedWorktree(r, 'wt-merged');
    publish(r);
    const { entries } = await scanRepo(r);
    const sys = makeSystem(entries, { gitPath: r.fx.gitPath });
    const { plan, token } = await planAndConfirm(sys, [idOf(wt)]);

    await writeFile(path.join(wt, 'wt-merged.txt'), 'edited after confirm\n');
    const run = await execute(sys, plan, token);

    expect(run.results[0]).toMatchObject({ status: 'skipped_changed', reason: 'changed' });
    expect(mutations()).toEqual([]);
    expect(existsSync(wt)).toBe(true);
    expect(auditFor(sys, idOf(wt))).toEqual(['skipped_changed:changed']);
  });

  it('skips with skipped_changed when a commit lands after confirm', async () => {
    const r = await gitRepo();
    const wt = await mergedWorktree(r, 'wt-merged');
    publish(r);
    const { entries } = await scanRepo(r);
    const sys = makeSystem(entries, { gitPath: r.fx.gitPath });
    const { plan, token } = await planAndConfirm(sys, [idOf(wt)]);

    await r.fx.commit(wt, 'late work', { 'late.txt': 'late\n' });
    const run = await execute(sys, plan, token);

    expect(run.results[0]).toMatchObject({ status: 'skipped_changed' });
    expect(mutations()).toEqual([]);
  });

  it('skips with skipped_changed when the re-derived argv differs (branch renamed, same HEAD)', async () => {
    const r = await gitRepo();
    const wt = await mergedWorktree(r, 'wt-merged');
    publish(r);
    const { entries } = await scanRepo(r);
    const sys = makeSystem(entries, { gitPath: r.fx.gitPath });
    const { plan, token } = await planAndConfirm(sys, [idOf(wt)], 'remove_with_branch');
    expect(plan.items[0]?.argv[1]).toEqual([
      'git',
      '-C',
      `${r.repo}/.git`,
      'branch',
      '-d',
      '--',
      'wt-merged',
    ]);

    r.fx.git(wt, ['branch', '-m', 'renamed']);
    const run = await execute(sys, plan, token);

    expect(run.results[0]).toMatchObject({ status: 'skipped_changed', reason: 'changed' });
    expect(mutations()).toEqual([]);
  });

  it('reports a refused branch -d as partial and keeps going; a vanished worktree still gets its branch -d', async () => {
    const r = await gitRepo();
    const squash = await squashWorktree(r, 'wt-squash');
    const gone = await mergedWorktree(r, 'wt-gone');
    const merged = await mergedWorktree(r, 'wt-merged');
    publish(r);
    const { entries } = await scanRepo(r);
    const sys = makeSystem(entries, { gitPath: r.fx.gitPath });
    const { plan, token } = await planAndConfirm(
      sys,
      [idOf(squash), idOf(gone), idOf(merged)],
      'remove_with_branch',
    );
    // Removed behind the app's back after confirmation.
    r.fx.git(r.repo, ['worktree', 'remove', gone]);

    const run = await execute(sys, plan, token);
    const res = byId(run);
    expect(res.get(idOf(squash))?.status).toBe('partial');
    expect(res.get(idOf(squash))?.stderrSummary).toMatch(/not fully merged/i);
    // The worktree vanished outside the app; its confirmed branch delete still ran.
    expect(res.get(idOf(gone))?.status).toBe('removed');
    expect(res.get(idOf(merged))?.status).toBe('removed');
    expect(run.results.map((x) => x.itemId)).toEqual([idOf(squash), idOf(gone), idOf(merged)]);

    // Executed argv deep-equals PlanItem.argv for every command that ran.
    expect(mutations()).toEqual([
      ...(plan.items[0]?.argv ?? []),
      plan.items[1]?.argv[1],
      ...(plan.items[2]?.argv ?? []),
    ]);
    // Two commands, two rows each.
    expect(auditFor(sys, idOf(squash))).toEqual([
      `started run=${run.runId}`,
      'exit=0',
      `started run=${run.runId}`,
      'exit=1',
    ]);
    expect(auditFor(sys, idOf(gone))).toEqual([`started run=${run.runId}`, 'exit=0']);
    expect(r.fx.git(r.repo, ['branch', '--list', 'wt-squash'])).toContain('wt-squash');
    expect(r.fx.git(r.repo, ['branch', '--list', 'wt-gone'])).toBe('');
    expect(r.fx.git(r.repo, ['branch', '--list', 'wt-merged'])).toBe('');
    // Every one of them is gone from the scan result (partial kept only the branch).
    expect([...(sys.scanUpdates[0]?.removedItemIds ?? [])].sort()).toEqual(
      [idOf(squash), idOf(gone), idOf(merged)].sort(),
    );
  });

  it('deletes the branch of every missing worktree of a repo, though the first prune drops them all', async () => {
    const r = await gitRepo();
    const a = await mergedWorktree(r, 'feat-a');
    const b = await mergedWorktree(r, 'feat-b');
    publish(r);
    await rm(a, { recursive: true, force: true });
    await rm(b, { recursive: true, force: true });
    const volumesRoot = path.join(r.fx.root, 'Volumes');
    const { entries } = await scanRepo(r, volumesRoot);
    const sys = makeSystem(entries, { gitPath: r.fx.gitPath, volumesRoot });
    const { plan, token } = await planAndConfirm(sys, [idOf(a), idOf(b)], 'remove_with_branch');
    const gitDir = `${r.repo}/.git`;
    expect(plan.items.map((i) => i.argv)).toEqual([
      [
        ['git', '-C', gitDir, 'worktree', 'prune'],
        ['git', '-C', gitDir, 'branch', '-d', '--', 'feat-a'],
      ],
      [
        ['git', '-C', gitDir, 'worktree', 'prune'],
        ['git', '-C', gitDir, 'branch', '-d', '--', 'feat-b'],
      ],
    ]);

    const run = await execute(sys, plan, token);
    expect(run.results).toEqual([
      { itemId: idOf(a), status: 'removed' },
      { itemId: idOf(b), status: 'removed' },
    ]);
    // One prune (b's entry went with a's), then each confirmed branch delete, exactly.
    expect(mutations()).toEqual([
      ['git', '-C', gitDir, 'worktree', 'prune'],
      ['git', '-C', gitDir, 'branch', '-d', '--', 'feat-a'],
      ['git', '-C', gitDir, 'branch', '-d', '--', 'feat-b'],
    ]);
    expect(r.fx.git(r.repo, ['branch', '--list', 'feat-a', 'feat-b'])).toBe('');
    expect(worktreePaths(r)).toEqual([r.repo]);
    const started = `started run=${run.runId}`;
    expect(auditFor(sys, idOf(a))).toEqual([started, 'exit=0', started, 'exit=0']);
    expect(auditFor(sys, idOf(b))).toEqual([started, 'exit=0']);
    expect(sys.registry.has(idOf(a))).toBe(false);
    expect(sys.registry.has(idOf(b))).toBe(false);
    expect(sys.scanUpdates).toEqual([{ removedItemIds: [idOf(a), idOf(b)], updatedWorktrees: [] }]);
  });

  it("re-checks the ref before a gone worktree's branch -d: moved is partial, deleted is already_gone, refused is partial", async () => {
    const r = await gitRepo();
    const a = await mergedWorktree(r, 'feat-a');
    const moved = await mergedWorktree(r, 'feat-moved');
    const deleted = await mergedWorktree(r, 'feat-deleted');
    const squash = await squashWorktree(r, 'feat-squash');
    publish(r);
    for (const wt of [a, moved, deleted, squash]) await rm(wt, { recursive: true, force: true });
    const volumesRoot = path.join(r.fx.root, 'Volumes');
    const { entries } = await scanRepo(r, volumesRoot);
    const sys = makeSystem(entries, { gitPath: r.fx.gitPath, volumesRoot });
    const ids = [a, moved, deleted, squash].map(idOf);
    const { plan, token } = await planAndConfirm(sys, ids, 'remove_with_branch');

    // After confirmation: one branch moves to another commit, one is deleted.
    const main = r.fx.git(r.repo, ['rev-parse', 'main~1']);
    r.fx.git(r.repo, ['update-ref', 'refs/heads/feat-moved', main]);
    r.fx.git(r.repo, ['update-ref', '-d', 'refs/heads/feat-deleted']);

    const run = await execute(sys, plan, token);
    const res = byId(run);
    expect(res.get(ids[0] as string)?.status).toBe('removed');
    expect(res.get(ids[1] as string)).toEqual({
      itemId: ids[1],
      status: 'partial',
      reason: 'changed',
    });
    expect(res.get(ids[2] as string)).toEqual({ itemId: ids[2], status: 'already_gone' });
    expect(res.get(ids[3] as string)).toMatchObject({
      status: 'partial',
      reason: 'command_failed',
    });
    expect(res.get(ids[3] as string)?.stderrSummary).toMatch(/not fully merged/i);

    const gitDir = `${r.repo}/.git`;
    expect(mutations()).toEqual([
      ['git', '-C', gitDir, 'worktree', 'prune'],
      ['git', '-C', gitDir, 'branch', '-d', '--', 'feat-a'],
      ['git', '-C', gitDir, 'branch', '-d', '--', 'feat-squash'],
    ]);
    expect(r.fx.git(r.repo, ['rev-parse', 'feat-moved'])).toBe(main);
    expect(r.fx.git(r.repo, ['branch', '--list', 'feat-squash'])).toContain('feat-squash');
    expect(auditFor(sys, ids[1] as string)).toEqual(['partial:changed']);
    expect(auditFor(sys, ids[2] as string)).toEqual(['already_gone']);
    expect(auditFor(sys, ids[3] as string)).toEqual([`started run=${run.runId}`, 'exit=1']);
  });

  it('prunes a missing worktree after the mount check', async () => {
    const r = await gitRepo();
    const wt = await mergedWorktree(r, 'wt-missing');
    publish(r);
    await rm(wt, { recursive: true, force: true });
    const volumesRoot = path.join(r.fx.root, 'Volumes');
    const { entries } = await scanRepo(r, volumesRoot);
    const sys = makeSystem(entries, { gitPath: r.fx.gitPath, volumesRoot });
    const { plan, token } = await planAndConfirm(sys, [idOf(wt)]);
    expect(plan.items[0]?.argv).toEqual([['git', '-C', `${r.repo}/.git`, 'worktree', 'prune']]);

    const run = await execute(sys, plan, token);
    expect(run.results[0]?.status).toBe('removed');
    expect(mutations()).toEqual(plan.items[0]?.argv);
    expect(worktreePaths(r)).toEqual([r.repo]);
  });

  it('blocks prune when another prunable entry of the repo sits on an unmounted volume', async () => {
    const r = await gitRepo();
    const wt = await mergedWorktree(r, 'wt-missing');
    publish(r);
    const volumesRoot = path.join(r.fx.root, 'Volumes');
    await mkdir(path.join(volumesRoot, 'USB'), { recursive: true });
    const usb = r.fx.addWorktree(r.repo, 'Volumes/USB/wt-usb', 'usb');
    await rm(wt, { recursive: true, force: true });
    const { entries } = await scanRepo(r, volumesRoot);
    const sys = makeSystem(entries, { gitPath: r.fx.gitPath, volumesRoot });
    const { plan, token } = await planAndConfirm(sys, [idOf(wt)]);

    // The drive is unplugged after confirmation: its worktree now looks prunable too.
    await rm(path.join(volumesRoot, 'USB'), { recursive: true, force: true });
    const run = await execute(sys, plan, token);

    expect(run.results[0]).toMatchObject({ status: 'skipped_blocked', reason: 'unmounted' });
    expect(mutations()).toEqual([]);
    expect(worktreePaths(r)).toContain(usb);
  });

  it('clears build dirs through clearBuildDirs with the confirmed deletePaths', async () => {
    const r = await gitRepo();
    const wt = r.fx.addWorktree(r.repo, 'wt-build', 'build');
    await r.fx.commit(wt, 'ignore build output', { '.gitignore': 'node_modules/\n' });
    r.fx.git(wt, ['push', '-q', 'origin', 'build']);
    await mkdir(path.join(wt, 'node_modules', 'pkg'), { recursive: true });
    await writeFile(path.join(wt, 'node_modules', 'pkg', 'index.js'), 'x'.repeat(10_000));
    const scanned = await scanRepo(r);
    // Sizes as the scanner would have measured them.
    const entries = scanned.entries.map((e): RegisteredWorktree =>
      e.itemId === idOf(wt)
        ? {
            ...e,
            item: {
              ...e.item,
              sizeBytes: 12_000,
              breakdown: [
                { path: 'node_modules', sizeBytes: 10_000 },
                { path: 'src', sizeBytes: 2_000 },
              ],
              buildDirs: [{ name: 'node_modules', path: 'node_modules', sizeBytes: 10_000 }],
            },
          }
        : e,
    );
    const sys = makeSystem(entries, { gitPath: r.fx.gitPath });
    const { plan, token } = await planAndConfirm(sys, [idOf(wt)], 'clear_build_dirs');
    expect(plan.items[0]?.deletePaths).toEqual([path.join(wt, 'node_modules')]);

    const run = await execute(sys, plan, token);
    expect(run.results[0]?.status).toBe('removed');
    expect(existsSync(path.join(wt, 'node_modules'))).toBe(false);
    expect(existsSync(wt)).toBe(true);
    expect(mutations()).toEqual([]);
    expect(vi.mocked(rm).mock.calls.map((c) => c[0])).toContain(path.join(wt, 'node_modules'));
    // The worktree itself stays in the registry and the scan result, with its new sizes.
    const after = sys.registry.getWorktree(idOf(wt))?.item;
    expect(after).toMatchObject({
      sizeBytes: 2_000,
      breakdown: [{ path: 'src', sizeBytes: 2_000 }],
      buildDirs: [],
    });
    expect(sys.scanUpdates).toEqual([{ removedItemIds: [], updatedWorktrees: [after] }]);
    expect(auditFor(sys, idOf(wt))).toEqual([`started run=${run.runId}`, 'removed']);
  });
});

// ---------------------------------------------------------------------------------------
// Docker

const VOLUME = 'cache-vol';
const DB_VOLUME = 'pgdata';

function dockerWorld(): RegisteredItem[] {
  docker.add('container', CONTAINER_ID);
  docker.add('image', IMAGE_ID);
  docker.add('volume', VOLUME);
  docker.add('volume', DB_VOLUME);
  return [
    dockerEntry('volume', VOLUME),
    dockerEntry('action', 'builder-prune'),
    dockerEntry('image', IMAGE_ID),
    dockerEntry('container', CONTAINER_ID),
    dockerEntry('volume', DB_VOLUME, { database: true }),
  ];
}

const MIXED_ORDER = [
  `dk:volume:${VOLUME}`,
  'dk:action:builder-prune',
  `dk:image:${IMAGE_ID}`,
  `dk:container:${CONTAINER_ID}`,
];

describe('docker items', () => {
  it('runs containers, images, volumes, then bulk actions, by the pinned context', async () => {
    const sys = makeSystem(dockerWorld());
    const { plan, token } = await planAndConfirm(sys, MIXED_ORDER);
    const run = await execute(sys, plan, token);

    expect(run.results.every((x) => x.status === 'removed')).toBe(true);
    expect(mutations()).toEqual([
      ['docker', '--context', CTX, 'container', 'rm', '--', CONTAINER_ID],
      ['docker', '--context', CTX, 'image', 'rm', '--', IMAGE_ID],
      ['docker', '--context', CTX, 'volume', 'rm', '--', VOLUME],
      ['docker', '--context', CTX, 'builder', 'prune', '--all', '--force'],
    ]);
    // Every executed argv is one the plan confirmed.
    const planned = plan.items.flatMap((i) => i.argv);
    for (const argv of mutations()) expect(planned).toContainEqual(argv);
    // Docker's own figures: item sizes plus the prune's "Total reclaimed space".
    expect(run.dockerReclaimedBytes).toBe(3 * 1234 + 1_500_000_000);
    expect(sys.cache.invalidateDockerItems).toHaveBeenCalled();
    expect(sys.registry.has(`dk:image:${IMAGE_ID}`)).toBe(false);
    expect(sys.registry.has('dk:action:builder-prune')).toBe(true);
    // Removed objects leave the scan result; the bulk action row stays.
    expect([...(sys.scanUpdates[0]?.removedItemIds ?? [])].sort()).toEqual(
      [`dk:container:${CONTAINER_ID}`, `dk:image:${IMAGE_ID}`, `dk:volume:${VOLUME}`].sort(),
    );
  });

  it('skips a Docker item whose fresh verdict needs an override that was never granted', async () => {
    const sys = makeSystem(dockerWorld());
    const { plan, token } = await planAndConfirm(sys, [`dk:volume:${VOLUME}`]);
    expect(plan.items[0]?.evaluation.needsOverride).toBe(false);
    // The policy changes between confirm and execute.
    drift.dockerNeedsOverride = true;
    const run = await execute(sys, plan, token);
    expect(run.results).toEqual([
      { itemId: `dk:volume:${VOLUME}`, status: 'skipped_blocked', reason: 'not_confirmed' },
    ]);
    expect(mutations()).toEqual([]);
    expect(docker.objects.has(`volume:${VOLUME}`)).toBe(true);
    expect(auditFor(sys, `dk:volume:${VOLUME}`)).toEqual(['skipped_blocked:not_confirmed']);
    expect(sys.scanUpdates).toEqual([]);
  });

  it('marks every Docker item skipped_changed when the daemon ID changed', async () => {
    const sys = makeSystem(dockerWorld());
    const { plan, token } = await planAndConfirm(sys, MIXED_ORDER);
    docker.daemonId = 'another-daemon';
    const run = await execute(sys, plan, token);

    expect(run.results).toHaveLength(4);
    for (const x of run.results)
      expect(x).toMatchObject({ status: 'skipped_changed', reason: 'changed' });
    expect(mutations()).toEqual([]);
    expect(sys.audit.map((a) => a.result)).toEqual(Array(4).fill('skipped_changed:changed'));
  });

  it('marks every Docker item skipped_changed when the active context changed', async () => {
    const sys = makeSystem(dockerWorld());
    const { plan, token } = await planAndConfirm(sys, MIXED_ORDER);
    docker.activeContext = 'colima';
    const run = await execute(sys, plan, token);
    expect(run.results.every((x) => x.status === 'skipped_changed')).toBe(true);
    expect(mutations()).toEqual([]);
  });

  it('does not stop on a failed or already-gone item', async () => {
    const sys = makeSystem(dockerWorld());
    const { plan, token } = await planAndConfirm(sys, MIXED_ORDER);
    docker.rmFail.set(IMAGE_ID, 'Error response from daemon: conflict: unable to remove image');
    docker.objects.delete(`container:${CONTAINER_ID}`);
    const run = await execute(sys, plan, token);
    const res = byId(run);

    expect(res.get(`dk:container:${CONTAINER_ID}`)?.status).toBe('already_gone');
    expect(res.get(`dk:image:${IMAGE_ID}`)).toMatchObject({
      status: 'failed',
      reason: 'command_failed',
      stderrSummary: 'Error response from daemon: conflict: unable to remove image',
    });
    expect(res.get(`dk:volume:${VOLUME}`)?.status).toBe('removed');
    expect(res.get('dk:action:builder-prune')?.status).toBe('removed');
  });

  it('re-resolves by inspect: a different CreatedAt is skipped_changed', async () => {
    const sys = makeSystem(dockerWorld());
    const { plan, token } = await planAndConfirm(sys, [`dk:image:${IMAGE_ID}`]);
    docker.add('image', IMAGE_ID, { created: '2026-02-02T00:00:00Z' });
    const run = await execute(sys, plan, token);
    expect(run.results[0]).toMatchObject({ status: 'skipped_changed' });
    expect(mutations()).toEqual([]);
  });

  it('re-checks volume use with ps --filter volume=<name>', async () => {
    const sys = makeSystem(dockerWorld());
    const { plan, token } = await planAndConfirm(sys, [`dk:volume:${VOLUME}`]);
    docker.users.set(`volume=${VOLUME}`, [CONTAINER_ID]);
    const run = await execute(sys, plan, token);
    expect(run.results[0]).toMatchObject({ status: 'skipped_blocked', reason: 'in_use' });
    expect(mutations()).toEqual([]);
    expect(
      spawns.some((s) => s.args.join(' ').includes(`ps -a --no-trunc --filter volume=${VOLUME}`)),
    ).toBe(true);
  });

  it('needs the typed confirmation for a database volume', async () => {
    const sys = makeSystem(dockerWorld());
    // Confirmed without the typed name: not confirmed, zero exec calls.
    let { plan, token } = await planAndConfirm(sys, [`dk:volume:${DB_VOLUME}`]);
    let run = await execute(sys, plan, token);
    expect(run.results[0]).toMatchObject({ status: 'skipped_blocked', reason: 'not_confirmed' });
    expect(mutations()).toEqual([]);

    // A wrong name never becomes a token.
    const { planId } = await sys.plans.create({
      itemIds: [`dk:volume:${DB_VOLUME}`],
      action: 'remove',
    });
    const dbPlan = sys.plans.get(planId);
    expect(
      await errorCode(() =>
        sys.confirmations.confirm({
          planId,
          planHash: dbPlan.planHash,
          overrides: [],
          typedConfirms: { [`dk:volume:${DB_VOLUME}`]: 'PGDATA' },
        }),
      ),
    ).toBe('TYPED_CONFIRM_MISMATCH');

    ({ plan, token } = await planAndConfirm(sys, [`dk:volume:${DB_VOLUME}`], 'remove', {
      typed: { [`dk:volume:${DB_VOLUME}`]: DB_VOLUME },
    }));
    run = await execute(sys, plan, token);
    expect(run.results[0]?.status).toBe('removed');
    expect(mutations()).toEqual([['docker', '--context', CTX, 'volume', 'rm', '--', DB_VOLUME]]);
  });

  it('runs no command without its started audit row, and still releases the lock', async () => {
    const sys = makeSystem(dockerWorld());
    const { plan, token } = await planAndConfirm(sys, MIXED_ORDER);
    sys.cache.appendAudit = () => {
      throw new Error('disk full');
    };
    const run = await execute(sys, plan, token);
    expect(run.results.every((x) => x.status === 'failed')).toBe(true);
    expect(mutations()).toEqual([]);
    expect(sys.lock.heldBy()).toBeNull();
    expect(sys.executor.isRunning()).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------
// Cancel, current, quit guard and handlers

describe('cancel, current and the quit guard', () => {
  it('lets the running child finish, then reports the rest as skipped_cancelled', async () => {
    const sys = makeSystem(dockerWorld());
    const listeners: ((e: { preventDefault(): void }) => void)[] = [];
    const app = {
      on: (_: 'before-quit', l: (e: { preventDefault(): void }) => void) => listeners.push(l),
      removeListener: vi.fn(),
    };
    const removeGuard = installQuitGuard(app, sys.executor);
    const quit = () => {
      const preventDefault = vi.fn();
      for (const l of listeners) l({ preventDefault });
      return preventDefault.mock.calls.length > 0;
    };

    const { plan, token } = await planAndConfirm(sys, MIXED_ORDER);
    expect(quit()).toBe(false);

    let snapshot: ReturnType<CleanupExecutor['current']> = null;
    let blockedQuit = false;
    let lockDuringRun: string | null = null;
    docker.rmDelayMs = 50;
    docker.onMutation = () => {
      snapshot = sys.executor.current();
      blockedQuit = quit();
      lockDuringRun = sys.lock.heldBy();
      expect(sys.executor.cancel()).toBe(true);
    };
    const started = sys.executor.execute({ planId: plan.planId, confirmationToken: token });
    const run = await started.done;

    expect(run.results.map((x) => x.status)).toEqual([
      'removed',
      'skipped_cancelled',
      'skipped_cancelled',
      'skipped_cancelled',
    ]);
    expect(run.results.slice(1).every((x) => x.reason === 'cancelled')).toBe(true);
    expect(mutations()).toEqual([
      ['docker', '--context', CTX, 'container', 'rm', '--', CONTAINER_ID],
    ]);
    // The child was never given an abort signal.
    const child = spawns.find(isMutating);
    expect(child?.opts).not.toHaveProperty('signal');

    expect(snapshot).toEqual({
      runId: started.runId,
      progress: [
        { runId: started.runId, itemId: `dk:container:${CONTAINER_ID}`, state: 'running' },
        { runId: started.runId, itemId: `dk:image:${IMAGE_ID}`, state: 'queued' },
        { runId: started.runId, itemId: `dk:volume:${VOLUME}`, state: 'queued' },
        { runId: started.runId, itemId: 'dk:action:builder-prune', state: 'queued' },
      ],
    });
    expect(blockedQuit).toBe(true);
    expect(lockDuringRun).toBe('cleanup');

    // After the run: idle, unlocked, quitting allowed.
    expect(sys.executor.current()).toBeNull();
    expect(sys.executor.cancel()).toBe(false);
    expect(sys.lock.heldBy()).toBeNull();
    expect(quit()).toBe(false);
    expect(sys.audit.filter((a) => a.result === 'skipped_cancelled:cancelled')).toHaveLength(3);
    // Progress ends on the final status of each item.
    expect(sys.progress.at(-1)).toEqual({
      runId: started.runId,
      itemId: 'dk:action:builder-prune',
      state: 'skipped_cancelled',
    });

    removeGuard();
    expect(app.removeListener).toHaveBeenCalledWith('before-quit', listeners[0]);
  });

  it('registers cleanup:execute, cleanup:cancel and cleanup:current on the gateway', async () => {
    const sys = makeSystem(dockerWorld());
    const handlers = new Map<string, (args: unknown) => unknown>();
    registerCleanupHandlers(
      {
        registerHandler: ((channel: string, h: (args: unknown) => unknown) =>
          handlers.set(channel, h)) as never,
      },
      { executor: sys.executor },
    );
    expect([...handlers.keys()].sort()).toEqual([
      'cleanup:cancel',
      'cleanup:current',
      'cleanup:execute',
    ]);
    expect(handlers.get('cleanup:current')?.(undefined)).toBeNull();
    expect(handlers.get('cleanup:cancel')?.(undefined)).toEqual({ cancelled: false });

    const { plan, token } = await planAndConfirm(sys, [`dk:volume:${VOLUME}`]);
    const value = handlers.get('cleanup:execute')?.({
      planId: plan.planId,
      confirmationToken: token,
    }) as { runId: string };
    expect(Object.keys(value)).toEqual(['runId']);
    expect(handlers.get('cleanup:current')?.(undefined)).toMatchObject({ runId: value.runId });
    await vi.waitFor(() => expect(sys.executor.isRunning()).toBe(false));

    const emit = vi.fn(() => true);
    const sink = cleanupEventSink({ emit } as never);
    sink.emitResult({ runId: 'r', results: [], worktreeFreedBytes: 0, dockerReclaimedBytes: 0 });
    expect(emit).toHaveBeenCalledWith('cleanup:result', expect.objectContaining({ runId: 'r' }));
  });
});

describe('withBuildDirsCleared', () => {
  const item = {
    sizeBytes: 1_000,
    breakdown: [
      { path: 'node_modules', sizeBytes: 300 },
      { path: 'packages', sizeBytes: 500 },
      { path: 'src', sizeBytes: 200 },
    ],
    buildDirs: [
      { name: 'node_modules', path: 'node_modules', sizeBytes: 300 },
      { name: 'node_modules', path: 'node_modules/x/node_modules', sizeBytes: 50 },
      { name: 'dist', path: 'packages/a/dist', sizeBytes: 120 },
      { name: 'dist', path: 'packages/b/dist', sizeBytes: 80 },
    ],
  } as unknown as WorktreeItem;

  it('drops cleared dirs (and dirs inside them) and takes their size off once', () => {
    const out = withBuildDirsCleared(item, ['node_modules', 'packages/a/dist']);
    expect(out.sizeBytes).toBe(1_000 - 300 - 120);
    expect(out.breakdown).toEqual([
      { path: 'packages', sizeBytes: 380 },
      { path: 'src', sizeBytes: 200 },
    ]);
    expect(out.buildDirs.map((d) => d.path)).toEqual(['packages/b/dist']);
  });

  it('returns the same item when nothing listed was cleared, and never goes below zero', () => {
    expect(withBuildDirsCleared(item, [])).toBe(item);
    expect(withBuildDirsCleared(item, ['target'])).toBe(item);
    const tiny = { ...item, sizeBytes: 10 } as WorktreeItem;
    expect(withBuildDirsCleared(tiny, ['node_modules']).sizeBytes).toBe(0);
  });
});

describe('summarizeStderr', () => {
  it('prefers error lines, drops hints and control characters, and caps the length', () => {
    expect(summarizeStderr('hint: use -D\nerror: the branch is not fully merged.\x1b[0m\n')).toBe(
      'error: the branch is not fully merged.',
    );
    expect(summarizeStderr('')).toBeUndefined();
    expect(summarizeStderr('x'.repeat(2000))?.length).toBe(500);
  });
});
