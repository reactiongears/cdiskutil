// One behaviour suite for the plan / confirm / execute contract (spec 3.3, 5.1), run against every
// implementation of the renderer-facing API: the scenario fake and the real main-process services.
// If the fake drifts from main, the same assertions fail on one side only.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CONFIRMATION_TOKEN_TTL_MS,
  type CduApi,
  type CleanupRunResult,
  type DockerItem,
  type ErrorCode,
  type IpcResult,
  type ScanResult,
  type WorktreeItem,
} from '@shared/contracts';

export interface PlanBehaviourHarness {
  client: CduApi;
  /** Moves the clock the plan and token lifetimes follow. */
  advance(ms: number): void;
  /**
   * Arms the next scan to stay in flight until the returned function is called, so a call made
   * "mid-scan" cannot race the scan's completion. May be a no-op when the scan is slow anyway.
   */
  holdNextScan(): () => void;
  dispose(): Promise<void> | void;
}

export type HarnessFactory = () => Promise<PlanBehaviourHarness> | PlanBehaviourHarness;

function expectFailure<T>(result: IpcResult<T>, code: ErrorCode): void {
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.error.code).toBe(code);
}

function unwrap<T>(result: IpcResult<T>): T {
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(`unexpected failure ${result.error.code}`);
  return result.value;
}

/** Starts a forced scan and resolves with its final result. */
async function scanAndWait(client: CduApi): Promise<ScanResult> {
  let unsubscribe: () => void = () => undefined;
  const done = new Promise<ScanResult>((resolve) => {
    unsubscribe = client.onScanResult((result) => {
      if (result.final) resolve(result);
    });
  });
  try {
    const started = unwrap(await client.scanStart({ force: true }));
    expect(started.status).toBe('started');
    return await done;
  } finally {
    unsubscribe();
  }
}

function removableWorktree(scan: ScanResult): WorktreeItem {
  const item = scan.worktrees.find(
    (w) => w.safety.removable && !w.safety.needsOverride && !w.safety.needsTypedConfirm,
  );
  if (item === undefined) throw new Error('the scan has no plainly removable worktree');
  return item;
}

function typedConfirmItem(scan: ScanResult): DockerItem {
  const item = scan.dockerItems.find(
    (d) => d.dockerKind === 'volume' && d.safety.removable && d.safety.needsTypedConfirm,
  );
  if (item === undefined) throw new Error('the scan has no volume that needs a typed confirmation');
  return item;
}

async function planFor(client: CduApi, itemId: string) {
  const { planId } = unwrap(await client.planCreate({ itemIds: [itemId], action: 'remove' }));
  const plan = unwrap(await client.planGet(planId));
  return { planId, plan };
}

async function confirmedPlan(client: CduApi, itemId: string) {
  const { planId, plan } = await planFor(client, itemId);
  const { confirmationToken } = unwrap(
    await client.planConfirm({
      planId,
      planHash: plan.planHash,
      overrides: [],
      typedConfirms: {},
    }),
  );
  return { planId, plan, confirmationToken };
}

export function planBehaviourSuite(label: string, make: HarnessFactory): void {
  describe(`plan behaviour: ${label}`, () => {
    let harness: PlanBehaviourHarness;
    let client: CduApi;
    let scan: ScanResult;

    beforeEach(async () => {
      harness = await make();
      client = harness.client;
      scan = await scanAndWait(client);
    });

    afterEach(async () => {
      await harness.dispose();
    });

    it('a plan is stale after a rescan: confirming it answers PLAN_STALE', async () => {
      const item = removableWorktree(scan);
      const { planId, plan } = await planFor(client, item.itemId);
      unwrap(
        await client.planConfirm({
          planId,
          planHash: plan.planHash,
          overrides: [],
          typedConfirms: {},
        }),
      );

      await scanAndWait(client);

      expectFailure(
        await client.planConfirm({
          planId,
          planHash: plan.planHash,
          overrides: [],
          typedConfirms: {},
        }),
        'PLAN_STALE',
      );
    });

    it('an expired confirmation token is rejected with TOKEN_INVALID', async () => {
      const item = removableWorktree(scan);
      const { planId, confirmationToken } = await confirmedPlan(client, item.itemId);

      harness.advance(CONFIRMATION_TOKEN_TTL_MS + 1000);

      expectFailure(await client.cleanupExecute({ planId, confirmationToken }), 'TOKEN_INVALID');
    });

    it('a token cannot be used twice: the second execute answers TOKEN_INVALID', async () => {
      const item = removableWorktree(scan);
      const { planId, confirmationToken } = await confirmedPlan(client, item.itemId);

      let unsubscribe: () => void = () => undefined;
      const finished = new Promise<CleanupRunResult>((resolve) => {
        unsubscribe = client.onCleanupResult(resolve);
      });
      try {
        const started = unwrap(await client.cleanupExecute({ planId, confirmationToken }));
        const result = await finished;
        expect(result.runId).toBe(started.runId);
      } finally {
        unsubscribe();
      }

      expectFailure(await client.cleanupExecute({ planId, confirmationToken }), 'TOKEN_INVALID');
    });

    it('planning and executing answer BUSY while a scan is running', async () => {
      const item = removableWorktree(scan);
      const { planId, confirmationToken } = await confirmedPlan(client, item.itemId);

      const release = harness.holdNextScan();
      let unsubscribe: () => void = () => undefined;
      const rescanned = new Promise<ScanResult>((resolve) => {
        unsubscribe = client.onScanResult((result) => {
          if (result.final) resolve(result);
        });
      });
      try {
        expect(unwrap(await client.scanStart({ force: true })).status).toBe('started');

        expectFailure(
          await client.planCreate({ itemIds: [item.itemId], action: 'remove' }),
          'BUSY',
        );
        expectFailure(await client.cleanupExecute({ planId, confirmationToken }), 'BUSY');
      } finally {
        release();
      }
      try {
        await rescanned;
      } finally {
        unsubscribe();
      }
    });

    it('a wrong typed name is rejected with TYPED_CONFIRM_MISMATCH; the exact name is accepted', async () => {
      const volume = typedConfirmItem(scan);
      const { planId, plan } = await planFor(client, volume.itemId);
      const planItem = plan.items.find((i) => i.itemId === volume.itemId);
      const expected = planItem?.expectedTypedName;
      expect(expected).toBeTruthy();
      if (expected === undefined) return;

      for (const typed of ['', 'not-the-name', expected.toUpperCase() + ' ', ` ${expected}`]) {
        if (typed === expected) continue;
        expectFailure(
          await client.planConfirm({
            planId,
            planHash: plan.planHash,
            overrides: [],
            typedConfirms: { [volume.itemId]: typed },
          }),
          'TYPED_CONFIRM_MISMATCH',
        );
      }

      const { confirmationToken } = unwrap(
        await client.planConfirm({
          planId,
          planHash: plan.planHash,
          overrides: [],
          typedConfirms: { [volume.itemId]: expected },
        }),
      );
      expect(confirmationToken.length).toBeGreaterThan(0);
    });
  });
}
