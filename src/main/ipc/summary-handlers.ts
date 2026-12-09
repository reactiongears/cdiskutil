// summary:get, summary:regenerate and auth:status. The renderer sends only an item id; main
// resolves it in the scan registry (inside the summary service). Registered by the composition
// root (CDU032a).
import type { SummaryService } from '../summary/summary-service';
import type { IpcGateway } from './gateway';

export interface SummaryHandlerDeps {
  summary: SummaryService;
}

export function registerSummaryHandlers(
  gateway: Pick<IpcGateway, 'registerHandler'>,
  deps: SummaryHandlerDeps,
): void {
  gateway.registerHandler('summary:get', (itemId) => deps.summary.get(itemId));
  gateway.registerHandler('summary:regenerate', (itemId) => deps.summary.regenerate(itemId));
  gateway.registerHandler('auth:status', () => deps.summary.authStatus());
}
