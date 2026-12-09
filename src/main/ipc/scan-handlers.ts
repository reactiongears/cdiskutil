// scan:start, scan:cancel and scan:current. Registered by the composition root (CDU032a).
import type { IpcGateway } from './gateway';
import type { ScanService } from '../scan/scan-service';

export function registerScanHandlers(
  gateway: Pick<IpcGateway, 'registerHandler'>,
  scan: ScanService,
): void {
  gateway.registerHandler('scan:start', (args) => scan.start({ force: args.force }));
  gateway.registerHandler('scan:cancel', () => ({ cancelled: scan.cancel() }));
  gateway.registerHandler('scan:current', () => scan.current());
}
