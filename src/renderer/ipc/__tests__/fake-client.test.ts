import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  IPC_INVOKE,
  PLAN_TTL_MS,
  type ChatEvent,
  type CleanupProgress,
  type CleanupRunResult,
  type ErrorCode,
  type IpcResult,
  type ScanProgress,
  type ScanResult,
  type SizeNode,
} from '@shared/contracts';
import { scanPercent } from '@lib/format/scan-progress';
import { createFakeClient, type FakeClient } from '../fake-client';
import { buildFixtureData, buildFixtureScan, buildLargeScan } from '../fixtures';
import { SCENARIOS, scenarioFromSearch } from '../scenarios';

const clients: FakeClient[] = [];
function makeClient(options: Parameters<typeof createFakeClient>[0] = {}): FakeClient {
  const client = createFakeClient(options);
  clients.push(client);
  return client;
}
afterEach(() => {
  for (const client of clients.splice(0)) client.dispose();
});

function value<T>(result: IpcResult<T>): T {
  if (!result.ok) throw new Error(`expected ok, got ${result.error.code}`);
  return result.value;
}
function code<T>(result: IpcResult<T>): ErrorCode {
  if (result.ok) throw new Error('expected a failure');
  return result.error.code;
}

/** Resolves with every payload up to and including the first one `isLast` accepts. */
function collect<T>(
  subscribe: (listener: (payload: T) => void) => () => void,
  isLast: (payload: T) => boolean,
): Promise<T[]> {
  return new Promise((resolve) => {
    const seen: T[] = [];
    const off = subscribe((payload) => {
      seen.push(payload);
      if (isLast(payload)) {
        off();
        resolve(seen);
      }
    });
  });
}

function leafCount(node: SizeNode): number {
  return node.children && node.children.length > 0
    ? node.children.reduce((sum, child) => sum + leafCount(child), 0)
    : 1;
}
function depthOf(node: SizeNode): number {
  return 1 + Math.max(0, ...(node.children ?? []).map(depthOf));
}

describe('fixtures', () => {
  const data = buildFixtureData();

  it('has at least 5 repos with every worktree state', () => {
    expect(new Set(data.worktrees.map((w) => w.repo)).size).toBeGreaterThanOrEqual(5);
    const flags = data.worktrees.map((w) => w.flags);
    expect(flags.some((f) => f.primary)).toBe(true);
    expect(flags.some((f) => f.merged)).toBe(true);
    expect(flags.some((f) => f.merged && f.stale)).toBe(true);
    expect(flags.some((f) => f.dirty)).toBe(true);
    expect(flags.some((f) => typeof f.unpushed === 'number' && f.unpushed > 0)).toBe(true);
    expect(flags.some((f) => f.stale && !f.merged)).toBe(true);
    expect(flags.some((f) => f.missing)).toBe(true);
    expect(data.worktrees.some((w) => w.path.includes(' '))).toBe(true);
  });

  it('carries evaluateSafety results (primary is kept, merged is safe)', () => {
    const primary = data.worktrees.find((w) => w.flags.primary);
    expect(primary?.safety).toMatchObject({ removable: false, verdict: 'Keep', tile: 'primary' });
    const merged = data.worktrees.find((w) => w.flags.merged && !w.flags.dirty);
    expect(merged?.safety).toMatchObject({ removable: true, verdict: 'Safe', tile: 'merged' });
  });

  it('has size trees three levels deep and a parent with more than 50 tiny children', () => {
    const trees = Object.values(data.trees);
    expect(Math.max(...trees.map(depthOf))).toBeGreaterThanOrEqual(4); // root + 3 levels
    const widest = Math.max(
      ...trees.flatMap(function widths(tree): number[] {
        return [tree.children?.length ?? 0, ...(tree.children ?? []).flatMap(widths)];
      }),
    );
    expect(widest).toBeGreaterThan(50);
    for (const worktree of data.worktrees) {
      const tree = data.trees[worktree.itemId];
      if (tree) expect(tree.sizeBytes).toBe(worktree.sizeBytes);
    }
  });

  it('covers every Docker state the UI renders', () => {
    const items = data.dockerItems;
    const volumes = items.filter((i) => i.dockerKind === 'volume');
    expect(volumes.some((v) => v.inUse === true)).toBe(true);
    expect(volumes.some((v) => v.safety.tile === 'database')).toBe(true);
    expect(volumes.some((v) => v.inUse === false && v.safety.tile !== 'database')).toBe(true);
    const images = items.filter((i) => i.dockerKind === 'image');
    expect(images.some((i) => i.meta.dangling === true)).toBe(true);
    expect(images.some((i) => i.meta.dangling === false)).toBe(true);
    const containers = items.filter((i) => i.dockerKind === 'container');
    expect(containers.some((c) => c.meta.state === 'running')).toBe(true);
    expect(containers.some((c) => c.meta.state === 'exited')).toBe(true);
    const actions = items.filter((i) => i.dockerKind === 'action').map((i) => i.dockerId);
    expect(actions.sort()).toEqual(['builder-prune', 'image-prune']);
  });

  it('buildLargeScan(5000) returns 5,000 leaves', () => {
    const large = buildLargeScan(5000);
    expect(large.scan.worktrees).toHaveLength(5000);
    expect(leafCount(large.tree)).toBe(5000);
    expect(large.leafCount).toBe(5000);
  });
});

describe('contract enforcement', () => {
  it('rejects with a schema error when a fixture drifts from the contract', async () => {
    const data = buildFixtureData();
    const victim = data.worktrees[0];
    if (!victim) throw new Error('no fixture');
    victim.sizeBytes = -5;
    const client = makeClient({ data });
    await expect(client.worktreeDetails(victim.itemId)).rejects.toThrow();
  });

  it('returns VALIDATION_FAILED for arguments the schema rejects', async () => {
    const client = makeClient();
    const result = await client.planCreate({ itemIds: [], action: 'remove' });
    expect(code(result)).toBe('VALIDATION_FAILED');
  });

  it('implements every invoke channel', () => {
    const client = makeClient();
    const camel = (channel: string): string => {
      const [head = '', tail = ''] = channel.split(':');
      return `${head}${tail.charAt(0).toUpperCase()}${tail.slice(1)}`;
    };
    for (const channel of Object.keys(IPC_INVOKE)) {
      expect(typeof (client as unknown as Record<string, unknown>)[camel(channel)]).toBe(
        'function',
      );
    }
  });
});

describe('scan', () => {
  it('emits progress, then a partial and a final result', async () => {
    const client = makeClient();
    const progress: ScanProgress[] = [];
    client.onScanProgress((p) => progress.push(p));
    const results = collect<ScanResult>(client.onScanResult, (r) => r.final);
    expect(value(await client.scanStart({ force: false })).status).toBe('started');
    expect(value(await client.scanStart({ force: false })).status).toBe('already_running');
    const seen = await results;
    expect(progress.map((p) => p.phase)).toEqual(
      expect.arrayContaining(['discover', 'git', 'size']),
    );
    expect(seen.length).toBeGreaterThanOrEqual(2);
    expect(seen.at(-2)?.final).toBe(false);
    const final = seen.at(-1);
    expect(final?.final).toBe(true);
    expect(final?.error).toBeUndefined();
    expect(final?.worktrees.length).toBeGreaterThanOrEqual(5);
    const current = value(await client.scanCurrent());
    expect(current.running).toBe(false);
    expect(current.result?.final).toBe(true);
    expect(value(await client.scanStart({ force: false })).status).toBe('cached');
  });

  it('counts repos read and worktrees measured, the way the scanner does', async () => {
    const client = makeClient();
    const progress: ScanProgress[] = [];
    client.onScanProgress((p) => progress.push(p));
    const results = collect<ScanResult>(client.onScanResult, (r) => r.final);
    await client.scanStart({ force: true });
    const final = (await results).at(-1) as ScanResult;

    const inPhase = (phase: ScanProgress['phase']): ScanProgress[] =>
      progress.filter((p) => p.phase === phase);
    const repoCount = new Set(final.worktrees.map((w) => w.repo)).size;
    const measurable = final.worktrees.filter((w) => !w.flags.missing).length;
    expect(measurable).toBeLessThan(final.worktrees.length); // the fixtures include a missing one

    expect(inPhase('git').every((p) => p.total === repoCount)).toBe(true);
    expect(inPhase('git').at(-1)?.done).toBe(repoCount);
    expect(inPhase('size').every((p) => p.total === measurable)).toBe(true);
    expect(inPhase('size').at(-1)?.done).toBe(measurable);
    for (const phase of ['git', 'size'] as const) {
      const done = inPhase(phase).map((p) => p.done ?? 0);
      expect(done).toEqual([...done].sort((a, b) => a - b));
    }
    for (const p of [...inPhase('discover'), ...inPhase('docker')]) {
      expect(p).not.toHaveProperty('done');
      expect(p).not.toHaveProperty('total');
    }

    const percents = progress.map(scanPercent);
    expect(percents).toEqual([...percents].sort((a, b) => a - b));
    expect(percents.at(-1)).toBe(90);
  });

  it('the failed scenario reports phase failed with a code, then a final result with error', async () => {
    const client = makeClient(SCENARIOS['scan-failed']);
    const progress: ScanProgress[] = [];
    client.onScanProgress((p) => progress.push(p));
    const results = collect<ScanResult>(client.onScanResult, (r) => r.final);
    await client.scanStart({ force: true });
    const final = (await results).at(-1);
    expect(progress.at(-1)).toMatchObject({ phase: 'failed', error: 'INTERNAL' });
    expect(final?.error?.code).toBe('INTERNAL');
  });

  it('the permission-denied scenario lists denied paths and fewer repos', async () => {
    const client = makeClient(SCENARIOS['permission-denied']);
    const results = collect<ScanResult>(client.onScanResult, (r) => r.final);
    await client.scanStart({ force: true });
    const final = (await results).at(-1);
    expect(final?.deniedPaths.length).toBeGreaterThan(0);
    expect(final?.error).toBeUndefined();
  });

  it('the empty scenario scans to nothing', async () => {
    const client = makeClient(SCENARIOS.empty);
    const results = collect<ScanResult>(client.onScanResult, (r) => r.final);
    await client.scanStart({ force: true });
    const final = (await results).at(-1);
    expect(final?.worktrees).toEqual([]);
    expect(final?.dockerItems).toEqual([]);
  });

  it.each(['not_installed', 'not_running', 'timed_out', 'unsupported_context', 'ok'] as const)(
    'reports Docker state %s',
    async (state) => {
      const client = makeClient({ docker: state });
      const results = collect<ScanResult>(client.onScanResult, (r) => r.final);
      await client.scanStart({ force: true });
      const final = (await results).at(-1);
      expect(final?.docker.state).toBe(state);
      expect(final?.dockerItems.length === 0).toBe(state !== 'ok');
      expect(value(await client.toolsStatus()).docker.found).toBe(state !== 'not_installed');
    },
  );

  it('cancel ends a running scan with a CANCELLED final result', async () => {
    const client = makeClient({ latencyMs: 1 });
    const results = collect<ScanResult>(client.onScanResult, (r) => r.final);
    await client.scanStart({ force: true });
    expect(value(await client.scanCancel()).cancelled).toBe(true);
    expect((await results).at(-1)?.error?.code).toBe('CANCELLED');
    expect(value(await client.scanCancel()).cancelled).toBe(false);
  });
});

async function scanned(options: Parameters<typeof createFakeClient>[0] = {}) {
  const client = makeClient(options);
  const done = collect<ScanResult>(client.onScanResult, (r) => r.final);
  await client.scanStart({ force: true });
  const scan = (await done).at(-1) as ScanResult;
  return { client, scan };
}

describe('plans', () => {
  it('creates, gets, confirms and executes with single-use tokens', async () => {
    const { client, scan } = await scanned();
    const merged = scan.worktrees.filter((w) => w.safety.verdict === 'Safe').map((w) => w.itemId);
    const { planId } = value(await client.planCreate({ itemIds: merged, action: 'remove' }));
    const plan = value(await client.planGet(planId));
    expect(plan.items).toHaveLength(merged.length);
    expect(plan.stale).toBe(false);

    const { confirmationToken } = value(
      await client.planConfirm({
        planId,
        planHash: plan.planHash,
        overrides: [],
        typedConfirms: {},
      }),
    );
    expect(value(await client.cleanupExecute({ planId, confirmationToken })).runId).toBeTruthy();
    expect(code(await client.cleanupExecute({ planId, confirmationToken }))).toBe('TOKEN_INVALID');
  });

  it('rejects a wrong typed name with TYPED_CONFIRM_MISMATCH', async () => {
    const { client, scan } = await scanned();
    const db = scan.dockerItems.find((i) => i.safety.tile === 'database');
    if (!db) throw new Error('no database volume fixture');
    const { planId } = value(await client.planCreate({ itemIds: [db.itemId], action: 'remove' }));
    const plan = value(await client.planGet(planId));
    expect(plan.items[0]?.expectedTypedName).toBe(db.name);
    const confirm = (typed: string) =>
      client.planConfirm({
        planId,
        planHash: plan.planHash,
        overrides: [],
        typedConfirms: { [db.itemId]: typed },
      });
    expect(code(await confirm('wrong-name'))).toBe('TYPED_CONFIRM_MISMATCH');
    expect(value(await confirm(db.name)).confirmationToken).toBeTruthy();
  });

  it('rejects a mismatched plan hash and an inapplicable action', async () => {
    const { client, scan } = await scanned();
    const image = scan.dockerItems.find((i) => i.dockerKind === 'image');
    if (!image) throw new Error('no image fixture');
    expect(
      code(await client.planCreate({ itemIds: [image.itemId], action: 'clear_build_dirs' })),
    ).toBe('ACTION_NOT_APPLICABLE');
    const { planId } = value(
      await client.planCreate({ itemIds: [image.itemId], action: 'remove' }),
    );
    expect(
      code(
        await client.planConfirm({ planId, planHash: 'nope', overrides: [], typedConfirms: {} }),
      ),
    ).toBe('PLAN_HASH_MISMATCH');
  });

  it('a forced rescan makes open plans PLAN_STALE', async () => {
    const { client, scan } = await scanned();
    const id = scan.worktrees.find((w) => w.safety.verdict === 'Safe')?.itemId;
    if (!id) throw new Error('no safe worktree');
    const { planId } = value(await client.planCreate({ itemIds: [id], action: 'remove' }));
    expect(value(await client.planGet(planId)).stale).toBe(false);
    const done = collect<ScanResult>(client.onScanResult, (r) => r.final);
    await client.scanStart({ force: true });
    await done;
    expect(code(await client.planGet(planId))).toBe('PLAN_STALE');
  });

  it('a plan older than 15 minutes is PLAN_EXPIRED', async () => {
    let time = 1_800_000_000_000;
    const { client, scan } = await scanned({ now: () => time });
    const id = scan.worktrees.find((w) => w.safety.verdict === 'Safe')?.itemId;
    if (!id) throw new Error('no safe worktree');
    const { planId } = value(await client.planCreate({ itemIds: [id], action: 'remove' }));
    time += PLAN_TTL_MS - 1;
    expect(value(await client.planGet(planId)).items).toHaveLength(1);
    time += 2;
    expect(code(await client.planGet(planId))).toBe('PLAN_EXPIRED');
  });

  it('unknown items and plans are NOT_FOUND', async () => {
    const client = makeClient();
    expect(code(await client.planGet('plan-404'))).toBe('NOT_FOUND');
    expect(code(await client.worktreeDetails('wt:/nowhere'))).toBe('NOT_FOUND');
    expect(code(await client.dockerDetails('dk:image:abcdef012345'))).toBe('NOT_FOUND');
  });
});

describe('cleanup', () => {
  async function runCleanup(options: Parameters<typeof createFakeClient>[0], itemIds?: string[]) {
    const { client, scan } = await scanned(options);
    const ids =
      itemIds ?? scan.worktrees.filter((w) => w.safety.verdict === 'Safe').map((w) => w.itemId);
    const { planId } = value(await client.planCreate({ itemIds: ids, action: 'remove' }));
    const plan = value(await client.planGet(planId));
    const { confirmationToken } = value(
      await client.planConfirm({
        planId,
        planHash: plan.planHash,
        overrides: [],
        typedConfirms: {},
      }),
    );
    const progress: CleanupProgress[] = [];
    client.onCleanupProgress((p) => progress.push(p));
    const result = collect<CleanupRunResult>(client.onCleanupResult, () => true);
    const { runId } = value(await client.cleanupExecute({ planId, confirmationToken }));
    return { client, ids, runId, progress, result };
  }

  it('returns a runId, emits per-item progress, then the result; current tracks the run', async () => {
    const { client, ids, runId, progress, result } = await runCleanup({});
    const current = value(await client.cleanupCurrent());
    expect(current?.runId).toBe(runId);
    expect(code(await client.cleanupExecute({ planId: 'x', confirmationToken: 'y' }))).toBe(
      'NOT_FOUND',
    );

    const [final] = await result;
    expect(final?.runId).toBe(runId);
    expect(final?.results.map((r) => r.itemId)).toEqual(ids);
    expect(final?.results.every((r) => r.status === 'removed' || r.status === 'already_gone')).toBe(
      true,
    );
    expect(final?.worktreeFreedBytes).toBeGreaterThan(0);
    for (const id of ids) {
      const states = progress.filter((p) => p.itemId === id).map((p) => p.state);
      expect(states[0]).toBe('queued');
      expect(states).toContain('running');
    }
    expect(value(await client.cleanupCurrent())).toBeNull();
  });

  it('the failed scenario fails the first removable item', async () => {
    const { result } = await runCleanup({ cleanup: 'failed' });
    const [final] = await result;
    expect(final?.results[0]).toMatchObject({ status: 'failed', reason: 'command_failed' });
    expect(final?.results[0]?.stderrSummary).toBeTruthy();
  });

  it('the skipped_changed scenario skips the first removable item', async () => {
    const { result } = await runCleanup({ cleanup: 'skipped_changed' });
    const [final] = await result;
    expect(final?.results[0]).toMatchObject({ status: 'skipped_changed', reason: 'changed' });
  });

  it('blocked and unconfirmed items are skipped, never removed', async () => {
    const { client, scan } = await scanned();
    const primary = scan.worktrees.find((w) => w.flags.primary)?.itemId;
    const dirty = scan.worktrees.find((w) => w.flags.dirty)?.itemId;
    if (!primary || !dirty) throw new Error('missing fixtures');
    const { planId } = value(
      await client.planCreate({ itemIds: [primary, dirty], action: 'remove' }),
    );
    const plan = value(await client.planGet(planId));
    const { confirmationToken } = value(
      await client.planConfirm({
        planId,
        planHash: plan.planHash,
        overrides: [],
        typedConfirms: {},
      }),
    );
    const result = collect<CleanupRunResult>(client.onCleanupResult, () => true);
    await client.cleanupExecute({ planId, confirmationToken });
    const [final] = await result;
    expect(final?.results.map((r) => [r.status, r.reason])).toEqual([
      ['skipped_blocked', 'primary'],
      ['skipped_blocked', 'not_confirmed'],
    ]);
  });

  it('cancel skips the remaining items', async () => {
    const { client, runId, result } = await runCleanup({ latencyMs: 1 });
    expect(value(await client.cleanupCancel()).cancelled).toBe(true);
    const [final] = await result;
    expect(final?.runId).toBe(runId);
    expect(final?.results.some((r) => r.status === 'skipped_cancelled')).toBe(true);
  });
});

describe('chat', () => {
  it('streams message_start, text_delta, plan and done under one messageId', async () => {
    const { client } = await scanned();
    const events = collect<ChatEvent>(client.onChatEvent, (e) => e.type === 'done');
    const { messageId } = value(await client.chatSend({ text: 'what can I delete?' }));
    const seen = await events;
    expect(new Set(seen.map((e) => e.messageId))).toEqual(new Set([messageId]));
    const types = seen.map((e) => e.type);
    expect(types).toEqual(expect.arrayContaining(['message_start', 'text_delta', 'plan', 'done']));
    expect(types[0]).toBe('message_start');
    expect(types.at(-1)).toBe('done');
    const planEvent = seen.find((e) => e.type === 'plan');
    if (planEvent?.type !== 'plan') throw new Error('no plan event');
    expect(value(await client.planGet(planEvent.planId)).items.length).toBeGreaterThan(0);
  });

  it('abort ends the stream early with done', async () => {
    const client = makeClient({ latencyMs: 5 });
    const events = collect<ChatEvent>(client.onChatEvent, (e) => e.type === 'done');
    const { messageId } = value(await client.chatSend({ text: 'hello' }));
    expect(value(await client.chatAbort({ messageId })).aborted).toBe(true);
    expect((await events).some((e) => e.type === 'plan')).toBe(false);
    expect(value(await client.chatAbort({ messageId })).aborted).toBe(false);
  });

  it.each(['signed_out', 'expired'] as const)(
    'rejects chat with AUTH_REQUIRED when %s',
    async (auth) => {
      const client = makeClient({ auth });
      expect(code(await client.chatSend({ text: 'hi' }))).toBe('AUTH_REQUIRED');
    },
  );
});

describe('auth, summaries and settings', () => {
  it('signed_out and expired make summaries unavailable; expired still reports signed in', async () => {
    const id = buildFixtureData().worktrees[0]?.itemId ?? '';
    const out = makeClient({ auth: 'signed_out' });
    expect(value(await out.authStatus()).state).toBe('signed_out');
    expect(value(await out.summaryGet(id))).toEqual({
      state: 'unavailable',
      reason: 'auth_required',
    });
    const expired = makeClient({ auth: 'expired' });
    expect(value(await expired.authStatus()).state).toBe('signed_in');
    expect(value(await expired.summaryGet(id))).toEqual({
      state: 'unavailable',
      reason: 'auth_required',
    });
  });

  it('returns ready, pending and unavailable summaries by scenario', async () => {
    const id = buildFixtureData().worktrees[0]?.itemId ?? '';
    expect(value(await makeClient().summaryGet(id)).state).toBe('ready');
    expect(value(await makeClient({ summaries: 'pending' }).summaryGet(id)).state).toBe('pending');
    expect(value(await makeClient({ summaries: 'failed' }).summaryRegenerate(id))).toEqual({
      state: 'unavailable',
      reason: 'failed',
    });
  });

  it('settings round-trip and the pick-directory scenario', async () => {
    const client = makeClient({ pickDirectory: null });
    expect(value(await client.dialogPickDirectory()).path).toBeNull();
    const updated = value(await client.settingsSet({ staleDays: 30 }));
    expect(updated.staleDays).toBe(30);
    expect(value(await client.settingsGet()).staleDays).toBe(30);
    expect(value(await makeClient().dialogPickDirectory()).path).toContain('_dev');
  });

  it('reports the delete disclaimer as accepted unless the scenario says otherwise', async () => {
    expect(value(await makeClient().settingsGet()).disclaimerAccepted).toBe(true);

    const fresh = makeClient(SCENARIOS['disclaimer-unaccepted']);
    expect(value(await fresh.settingsGet()).disclaimerAccepted).toBe(false);
    expect(value(await fresh.settingsSet({ disclaimerAccepted: true })).disclaimerAccepted).toBe(
      true,
    );
    expect(value(await fresh.settingsGet()).disclaimerAccepted).toBe(true);
  });

  it('answers system:quit without ending anything', async () => {
    expect(value(await makeClient().systemQuit())).toEqual({ requested: true });
  });

  it('opens only allowlisted external links', async () => {
    const client = makeClient();
    expect(value(await client.shellOpenExternal({ url: 'https://github.com/x' })).opened).toBe(
      true,
    );
    expect(code(await client.shellOpenExternal({ url: 'https://evil.example/' }))).toBe(
      'VALIDATION_FAILED',
    );
  });
});

describe('scenarios', () => {
  it('maps ?scenario= and ?latency= to options', () => {
    expect(scenarioFromSearch('?scenario=docker-not-running&latency=20')).toEqual({
      docker: 'not_running',
      latencyMs: 20,
    });
    expect(scenarioFromSearch('')).toEqual({});
    expect(scenarioFromSearch('?scenario=disclaimer-unaccepted')).toEqual({
      disclaimerAccepted: false,
    });
  });

  it('the scanning scenario spaces a scan out over time, apart from invoke latency', async () => {
    expect(scenarioFromSearch('?scenario=scanning')).toEqual({ scanStepMs: 700 });
    vi.useFakeTimers();
    try {
      const client = makeClient(SCENARIOS.scanning);
      const seen: ScanProgress[] = [];
      client.onScanProgress((p) => seen.push(p));
      await client.scanStart({ force: true });
      expect(seen).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(699);
      expect(seen).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(seen).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(7 * 700);
      expect(seen).toHaveLength(9);
      expect(value(await client.scanCurrent()).running).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('the large scenario serves 5,000 worktrees', async () => {
    const { scan } = await scanned({ scan: 'large', largeScan: buildLargeScan(5000).scan });
    expect(scan.worktrees).toHaveLength(5000);
    expect(buildFixtureScan().worktrees.length).toBeLessThan(50);
  });
});
