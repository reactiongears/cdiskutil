import type { CleanupAction, ItemId } from '@shared/contracts';

/**
 * What the renderer asked main to plan, by planId. A stored plan does not say which action made
 * it, and Re-plan must ask for the same thing again; the queue records it here when it creates a
 * plan. Chat plans are not recorded: Re-plan reads their ids from the loaded plan and uses
 * 'remove'.
 */
export interface PlanRequest {
  itemIds: readonly ItemId[];
  action: CleanupAction;
}

const MAX_REMEMBERED = 20;
const requests = new Map<string, PlanRequest>();

export function rememberPlan(planId: string, request: PlanRequest): void {
  requests.delete(planId);
  requests.set(planId, request);
  while (requests.size > MAX_REMEMBERED) {
    const oldest = requests.keys().next().value;
    if (oldest === undefined) break;
    requests.delete(oldest);
  }
}

export function recallPlan(planId: string): PlanRequest | undefined {
  return requests.get(planId);
}
