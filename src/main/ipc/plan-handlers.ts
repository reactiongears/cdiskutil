// plan:create, plan:get and plan:confirm. The gateway strict-parses every argument first, so the
// renderer can send only ItemIds, an action, a planId, a planHash, override ids and typed names;
// paths, argv and plan bodies are never accepted. Registered by the composition root (CDU032a).
import type { ConfirmationService } from '../plan/confirmation';
import type { PlanRegistry } from '../plan/plan-registry';
import type { IpcGateway } from './gateway';

export interface PlanHandlerDeps {
  plans: Pick<PlanRegistry, 'create' | 'get'>;
  confirmations: Pick<ConfirmationService, 'confirm'>;
}

export function registerPlanHandlers(
  gateway: Pick<IpcGateway, 'registerHandler'>,
  deps: PlanHandlerDeps,
): void {
  gateway.registerHandler('plan:create', (args) =>
    deps.plans.create({ itemIds: args.itemIds, action: args.action }),
  );
  gateway.registerHandler('plan:get', (planId) => deps.plans.get(planId));
  gateway.registerHandler('plan:confirm', (args) =>
    deps.confirmations.confirm({
      planId: args.planId,
      planHash: args.planHash,
      overrides: args.overrides,
      typedConfirms: args.typedConfirms,
    }),
  );
}
