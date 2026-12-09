// One exclusive lock shared by the scan service and the cleanup executor (spec 5.1): a scan and a
// cleanup never run at the same time. Whoever fails to take it reports BUSY to the renderer.

export type OperationKind = 'scan' | 'cleanup';

export interface OperationLock {
  /**
   * Takes the lock for `kind`. Returns a release function, or null when someone holds it
   * already. The release function is idempotent and only releases its own acquisition.
   */
  tryAcquire(kind: OperationKind): (() => void) | null;
  /** Who holds the lock right now, or null when it is free. */
  heldBy(): OperationKind | null;
}

export function createOperationLock(): OperationLock {
  let holder: { kind: OperationKind } | null = null;
  return {
    tryAcquire(kind) {
      if (holder !== null) return null;
      const mine = { kind };
      holder = mine;
      return () => {
        if (holder === mine) holder = null;
      };
    },
    heldBy: () => holder?.kind ?? null,
  };
}
