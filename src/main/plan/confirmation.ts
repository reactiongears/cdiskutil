// plan:confirm and confirmation tokens (spec 3.3, 5.1): the consent boundary.
//
// confirm() checks what the sheet sent against main's stored plan and, only when every check
// passes, issues a single-use token bound to planId + planHash + the overrides + the typed
// confirmations, expiring CONFIRMATION_TOKEN_TTL_MS later:
//   - planHash must equal the stored plan's hash (PLAN_HASH_MISMATCH);
//   - overrides must name only removable items that need an override (VALIDATION_FAILED);
//   - typedConfirms may name only removable items that need typed confirmation
//     (VALIDATION_FAILED) and each value must equal the expected name exactly: case-sensitive,
//     untrimmed (TYPED_CONFIRM_MISMATCH).
// An item whose control is not met is simply not confirmed; the executor skips it.
//
// consumeToken() is the only way to a grant. It burns the plan's outstanding token on every
// call, rejects an expired token or a plan that is no longer confirmable, and registers the
// frozen grant with registerGrant so the executor can mint exactly one permit from it.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { CONFIRMATION_TOKEN_TTL_MS, type CleanupPlan, type PlanItem } from '@shared/contracts';
import { registerGrant } from '../cleanup/execution-permit';
import { IpcError } from '../ipc/gateway';

/** What the user approved for one plan. Frozen; registered as an ExecutionGrant. */
export interface ConfirmationGrant {
  readonly planId: string;
  readonly planHash: string;
  /** Sorted, unique ItemIds whose override the user checked. */
  readonly overrides: readonly string[];
  /** ItemId -> the exact name the user typed (only matching entries are ever accepted). */
  readonly typedConfirms: Readonly<Record<string, string>>;
}

export interface ConfirmRequest {
  planId: string;
  planHash: string;
  overrides: readonly string[];
  typedConfirms: Readonly<Record<string, string>>;
}

/** The plan registry surface confirmation needs. */
export interface ConfirmablePlans {
  /** Throws NOT_FOUND, PLAN_EXPIRED or PLAN_STALE when the plan cannot be confirmed. */
  requireConfirmable(planId: string): Readonly<Omit<CleanupPlan, 'stale'>>;
  onInvalidated?(listener: () => void): () => void;
}

export interface ConfirmationOptions {
  now?: () => number;
  /** 32 random bytes; injectable for tests only. */
  randomToken?: () => Buffer;
}

interface TokenRecord {
  readonly token: Buffer;
  readonly expiresAt: number;
  readonly grant: ConfirmationGrant;
}

const TOKEN_BYTES = 32;

function tokenInvalid(): IpcError {
  return new IpcError('TOKEN_INVALID', 'The confirmation is no longer valid. Confirm again.');
}

export function createConfirmationService(
  plans: ConfirmablePlans,
  opts: ConfirmationOptions = {},
): ConfirmationService {
  return new ConfirmationService(plans, opts);
}

export class ConfirmationService {
  private readonly now: () => number;
  private readonly randomToken: () => Buffer;
  /** At most one outstanding token per plan; a new confirm replaces the previous token. */
  private readonly tokens = new Map<string, TokenRecord>();
  private readonly unsubscribe: (() => void) | undefined;

  constructor(
    private readonly plans: ConfirmablePlans,
    opts: ConfirmationOptions = {},
  ) {
    this.now = opts.now ?? Date.now;
    this.randomToken = opts.randomToken ?? (() => randomBytes(TOKEN_BYTES));
    // A rescan invalidates every plan, and with it every outstanding token.
    this.unsubscribe = plans.onInvalidated?.(() => this.tokens.clear());
  }

  dispose(): void {
    this.unsubscribe?.();
    this.tokens.clear();
  }

  /** plan:confirm. Returns a token only when every check passes; nothing is stored otherwise. */
  confirm(request: ConfirmRequest): { confirmationToken: string } {
    this.sweep();
    const plan = this.plans.requireConfirmable(request.planId);
    if (typeof request.planHash !== 'string' || request.planHash !== plan.planHash) {
      throw new IpcError('PLAN_HASH_MISMATCH', 'The plan changed. Review it again.');
    }

    const byId = new Map<string, PlanItem>(plan.items.map((item) => [item.itemId, item]));

    const overrides = new Set<string>();
    for (const itemId of request.overrides) {
      const item = typeof itemId === 'string' ? byId.get(itemId) : undefined;
      if (item === undefined || !item.evaluation.removable || !item.evaluation.needsOverride) {
        throw new IpcError('VALIDATION_FAILED', 'An override names an item that does not need one');
      }
      overrides.add(itemId);
    }

    const typed = new Map<string, string>();
    for (const [itemId, value] of Object.entries(request.typedConfirms)) {
      const item = byId.get(itemId);
      if (
        item === undefined ||
        !item.evaluation.removable ||
        !item.evaluation.needsTypedConfirm ||
        item.expectedTypedName === undefined
      ) {
        throw new IpcError(
          'VALIDATION_FAILED',
          'A typed confirmation names an item that does not need one',
        );
      }
      if (typeof value !== 'string' || value !== item.expectedTypedName) {
        throw new IpcError('TYPED_CONFIRM_MISMATCH', 'The typed name does not match exactly');
      }
      typed.set(itemId, value);
    }

    const token = this.randomToken();
    if (!Buffer.isBuffer(token) || token.length !== TOKEN_BYTES) {
      throw new IpcError('INTERNAL', 'Internal error');
    }
    const grant: ConfirmationGrant = Object.freeze({
      planId: plan.planId,
      planHash: plan.planHash,
      overrides: Object.freeze([...overrides].sort()),
      typedConfirms: Object.freeze(
        Object.fromEntries([...typed].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
      ),
    });
    this.tokens.set(plan.planId, {
      token,
      expiresAt: this.now() + CONFIRMATION_TOKEN_TTL_MS,
      grant,
    });
    return { confirmationToken: token.toString('base64url') };
  }

  /**
   * Exchanges a confirmation token for its bound grant, exactly once. Registers the grant with
   * registerGrant so the executor can mint the run's permit. Throws TOKEN_INVALID (wrong,
   * reused or expired token), or NOT_FOUND / PLAN_EXPIRED / PLAN_STALE for the plan.
   */
  consumeToken(planId: string, token: string): ConfirmationGrant {
    const record = typeof planId === 'string' ? this.tokens.get(planId) : undefined;
    // Single use: any attempt burns the outstanding token, right or wrong.
    if (record !== undefined) this.tokens.delete(planId);
    if (record === undefined || typeof token !== 'string') throw tokenInvalid();

    const presented = Buffer.from(token, 'base64url');
    if (
      presented.length !== record.token.length ||
      presented.toString('base64url') !== token ||
      !timingSafeEqual(presented, record.token)
    ) {
      throw tokenInvalid();
    }
    if (this.now() >= record.expiresAt) throw tokenInvalid();

    const plan = this.plans.requireConfirmable(planId);
    if (plan.planId !== record.grant.planId || plan.planHash !== record.grant.planHash) {
      throw tokenInvalid();
    }
    registerGrant(record.grant);
    return record.grant;
  }

  private sweep(): void {
    const now = this.now();
    for (const [planId, record] of this.tokens) {
      if (now >= record.expiresAt) this.tokens.delete(planId);
    }
  }
}
