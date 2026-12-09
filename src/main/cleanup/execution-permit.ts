// Execution grants and permits (spec 5.1, 5.2): the code-level proof that a confirmation
// sheet was accepted before anything mutating runs.
//
// Grants and permits are tracked by object identity in module-private WeakSets, so a
// look-alike object, a structured clone or a deserialized copy is never a permit.
//   registerGrant          only src/main/plan/confirmation.ts (when consumeToken succeeds)
//   createExecutionPermit  only src/main/cleanup/executor.ts (one permit per grant)
//   assertPermit           run-mutating.ts, before every mutating spawn
//   revokePermit           executor.ts, when a run ends or is cancelled
// The import restrictions are enforced by cdu/import-boundaries (tests/lint/boundaries.test.ts).

/** A grant is any object minted by confirmation.ts; only its identity matters here. */
export type ExecutionGrant = object;

declare const permitBrand: unique symbol;
export interface ExecutionPermit {
  readonly runId: string;
  readonly [permitBrand]: true;
}

export class PermitError extends Error {
  readonly code = 'TOKEN_INVALID' as const;
  constructor(message: string) {
    super(message);
    this.name = 'PermitError';
  }
}

const grants = new WeakSet<object>();
const usedGrants = new WeakSet<object>();
const livePermits = new WeakSet<object>();

function isObject(value: unknown): value is object {
  return (typeof value === 'object' && value !== null) || typeof value === 'function';
}

/** Records a grant. A grant can be registered once. */
export function registerGrant(grant: ExecutionGrant): void {
  if (!isObject(grant)) throw new PermitError('grant must be an object');
  if (grants.has(grant) || usedGrants.has(grant)) throw new PermitError('grant already registered');
  grants.add(grant);
}

/** Exchanges a registered grant for a permit. A second call for the same grant throws. */
export function createExecutionPermit(grant: ExecutionGrant, runId: string): ExecutionPermit {
  if (!isObject(grant) || !grants.has(grant)) throw new PermitError('unknown grant');
  if (usedGrants.has(grant)) throw new PermitError('grant already used');
  if (typeof runId !== 'string' || runId.length === 0) throw new PermitError('runId required');
  grants.delete(grant);
  usedGrants.add(grant);
  const permit = Object.freeze({ runId }) as ExecutionPermit;
  livePermits.add(permit);
  return permit;
}

/** Throws unless `permit` is a live permit returned by createExecutionPermit. */
export function assertPermit(permit: unknown): asserts permit is ExecutionPermit {
  if (!isObject(permit) || !livePermits.has(permit)) {
    throw new PermitError('no valid execution permit');
  }
}

/** Revokes a permit; later assertPermit calls on it throw. Idempotent. */
export function revokePermit(permit: ExecutionPermit): void {
  if (isObject(permit)) livePermits.delete(permit);
}
