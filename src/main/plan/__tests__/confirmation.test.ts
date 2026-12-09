import { afterEach, describe, expect, it, vi } from 'vitest';
import { CONFIRMATION_TOKEN_TTL_MS } from '@shared/contracts';
import * as permitModule from '../../cleanup/execution-permit';
import { createExecutionPermit } from '../../cleanup/execution-permit';
import { createConfirmationService } from '../confirmation';
import { dockerEntry, errorCode, makeHarness, worktreeEntry } from './fixtures';

vi.mock('../../cleanup/execution-permit', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../cleanup/execution-permit')>();
  return { ...actual, registerGrant: vi.fn(actual.registerGrant) };
});

afterEach(() => {
  vi.mocked(permitModule.registerGrant).mockClear();
});

async function setup() {
  const dirty = worktreeEntry('dirty', { flags: { dirty: true }, dirtyFileCount: 3 });
  const clean = worktreeEntry('clean');
  const db = dockerEntry('volume', 'mydb', { database: true });
  const h = makeHarness([dirty, clean, db]);
  const confirmations = createConfirmationService(h.plans, { now: () => h.clock.now });
  const { planId } = await h.plans.create({
    itemIds: [dirty.itemId, clean.itemId, db.itemId],
    action: 'remove',
  });
  const planHash = h.plans.get(planId).planHash;
  return { h, confirmations, planId, planHash, dirty, clean, db };
}

describe('plan:confirm', () => {
  it('issues a token bound to the plan, overrides and typed confirms; consumeToken returns them', async () => {
    const { confirmations, planId, planHash, dirty, db } = await setup();
    const { confirmationToken } = confirmations.confirm({
      planId,
      planHash,
      overrides: [dirty.itemId, dirty.itemId],
      typedConfirms: { [db.itemId]: 'mydb' },
    });
    expect(Buffer.from(confirmationToken, 'base64url')).toHaveLength(32);

    const grant = confirmations.consumeToken(planId, confirmationToken);
    expect(grant).toEqual({
      planId,
      planHash,
      overrides: [dirty.itemId],
      typedConfirms: { [db.itemId]: 'mydb' },
    });
    expect(Object.isFrozen(grant)).toBe(true);
    expect(Object.isFrozen(grant.overrides)).toBe(true);
    expect(Object.isFrozen(grant.typedConfirms)).toBe(true);
    expect(permitModule.registerGrant).toHaveBeenCalledTimes(1);
    expect(permitModule.registerGrant).toHaveBeenCalledWith(grant);
    // Registered for real: the executor can mint exactly one permit from it.
    expect(() => createExecutionPermit(grant, 'run-1')).not.toThrow();
    expect(() => createExecutionPermit(grant, 'run-2')).toThrow();
  });

  it.each([['Mydb'], ['mydb '], [' mydb'], ['']])(
    'rejects typed name %j for volume mydb with TYPED_CONFIRM_MISMATCH and issues no token',
    async (typed) => {
      const { h, planId, planHash, db } = await setup();
      const random = vi.fn(() => Buffer.alloc(32, 1));
      const strict = createConfirmationService(h.plans, {
        now: () => h.clock.now,
        randomToken: random,
      });
      expect(
        await errorCode(() =>
          strict.confirm({
            planId,
            planHash,
            overrides: [],
            typedConfirms: { [db.itemId]: typed },
          }),
        ),
      ).toBe('TYPED_CONFIRM_MISMATCH');
      expect(random).not.toHaveBeenCalled();
      expect(
        await errorCode(() =>
          strict.consumeToken(planId, Buffer.alloc(32, 1).toString('base64url')),
        ),
      ).toBe('TOKEN_INVALID');
      expect(permitModule.registerGrant).not.toHaveBeenCalled();
    },
  );

  it('rejects a wrong plan hash and overrides or typed confirms for items that do not need them', async () => {
    const { confirmations, planId, planHash, dirty, clean, db } = await setup();
    const base = { planId, planHash, overrides: [] as string[], typedConfirms: {} };
    expect(
      await errorCode(() => confirmations.confirm({ ...base, planHash: 'f'.repeat(64) })),
    ).toBe('PLAN_HASH_MISMATCH');
    expect(
      await errorCode(() => confirmations.confirm({ ...base, overrides: [clean.itemId] })),
    ).toBe('VALIDATION_FAILED');
    expect(await errorCode(() => confirmations.confirm({ ...base, overrides: [db.itemId] }))).toBe(
      'VALIDATION_FAILED',
    );
    expect(
      await errorCode(() =>
        confirmations.confirm({ ...base, overrides: ['wt:/Users/u/not-in-plan'] }),
      ),
    ).toBe('VALIDATION_FAILED');
    expect(
      await errorCode(() =>
        confirmations.confirm({ ...base, typedConfirms: { [dirty.itemId]: 'x' } }),
      ),
    ).toBe('VALIDATION_FAILED');
    expect(await errorCode(() => confirmations.confirm({ ...base, planId: 'nope' }))).toBe(
      'NOT_FOUND',
    );
  });
});

describe('consumeToken', () => {
  it('is single-use', async () => {
    const { confirmations, planId, planHash } = await setup();
    const { confirmationToken } = confirmations.confirm({
      planId,
      planHash,
      overrides: [],
      typedConfirms: {},
    });
    confirmations.consumeToken(planId, confirmationToken);
    expect(await errorCode(() => confirmations.consumeToken(planId, confirmationToken))).toBe(
      'TOKEN_INVALID',
    );
    expect(permitModule.registerGrant).toHaveBeenCalledTimes(1);
  });

  it('is rejected after 60 s', async () => {
    const { h, confirmations, planId, planHash } = await setup();
    const confirm = () =>
      confirmations.confirm({ planId, planHash, overrides: [], typedConfirms: {} })
        .confirmationToken;

    const t1 = confirm();
    h.clock.now += CONFIRMATION_TOKEN_TTL_MS - 1;
    expect(confirmations.consumeToken(planId, t1).planId).toBe(planId);

    const t2 = confirm();
    h.clock.now += CONFIRMATION_TOKEN_TTL_MS;
    expect(await errorCode(() => confirmations.consumeToken(planId, t2))).toBe('TOKEN_INVALID');
  });

  it('is rejected for a different plan or plan hash, and a wrong token burns the real one', async () => {
    const { h, confirmations, planId, planHash, clean } = await setup();
    const other = (await h.plans.create({ itemIds: [clean.itemId], action: 'remove' })).planId;
    const otherHash = h.plans.get(other).planHash;
    expect(otherHash).not.toBe(planHash);

    const tokenA = confirmations.confirm({
      planId,
      planHash,
      overrides: [],
      typedConfirms: {},
    }).confirmationToken;
    // A token for plan A does not work for plan B (which has a different hash).
    confirmations.confirm({ planId: other, planHash: otherHash, overrides: [], typedConfirms: {} });
    expect(await errorCode(() => confirmations.consumeToken(other, tokenA))).toBe('TOKEN_INVALID');
    // Plan A's hash with plan B's id is refused at confirm time.
    expect(
      await errorCode(() =>
        confirmations.confirm({ planId: other, planHash, overrides: [], typedConfirms: {} }),
      ),
    ).toBe('PLAN_HASH_MISMATCH');

    // A garbage token for plan A burns tokenA too.
    expect(await errorCode(() => confirmations.consumeToken(planId, 'garbage'))).toBe(
      'TOKEN_INVALID',
    );
    expect(await errorCode(() => confirmations.consumeToken(planId, tokenA))).toBe('TOKEN_INVALID');

    // A newer confirmation replaces the older token.
    const t1 = confirmations.confirm({
      planId,
      planHash,
      overrides: [],
      typedConfirms: {},
    }).confirmationToken;
    const t2 = confirmations.confirm({
      planId,
      planHash,
      overrides: [],
      typedConfirms: {},
    }).confirmationToken;
    expect(t1).not.toBe(t2);
    expect(await errorCode(() => confirmations.consumeToken(planId, t1))).toBe('TOKEN_INVALID');
    expect(permitModule.registerGrant).not.toHaveBeenCalled();
  });

  it('is rejected after rescan invalidation, and the stale plan cannot be confirmed again', async () => {
    const { h, confirmations, planId, planHash } = await setup();
    const token = confirmations.confirm({
      planId,
      planHash,
      overrides: [],
      typedConfirms: {},
    }).confirmationToken;
    h.scan.complete();
    expect(await errorCode(() => confirmations.consumeToken(planId, token))).toBe('TOKEN_INVALID');
    expect(
      await errorCode(() =>
        confirmations.confirm({ planId, planHash, overrides: [], typedConfirms: {} }),
      ),
    ).toBe('PLAN_STALE');
    expect(permitModule.registerGrant).not.toHaveBeenCalled();
  });

  it('rejects a token whose plan expired, even within 60 s of confirming', async () => {
    const { h, confirmations, planId, planHash } = await setup();
    h.clock.now += 15 * 60 * 1000 - 1_000;
    const token = confirmations.confirm({
      planId,
      planHash,
      overrides: [],
      typedConfirms: {},
    }).confirmationToken;
    h.clock.now += 1_000;
    expect(await errorCode(() => confirmations.consumeToken(planId, token))).toBe('PLAN_EXPIRED');
    expect(permitModule.registerGrant).not.toHaveBeenCalled();
  });
});
