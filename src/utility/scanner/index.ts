// Scanner utility process entry. Under Electron, main forks this file with utilityProcess.fork and
// transfers a MessagePort in the first message; if none arrives, RPC runs over parentPort itself.
// Without parentPort (a plain `node` fork with an IPC channel, used by the headless fork test)
// RPC runs over Node process IPC. Read-only: nothing here deletes or writes outside the scratch dirs.
import { sweepScratchDirs } from '@node/fs/scratch-dir';
import {
  fromEventPort,
  fromProcessIpc,
  type EventPortLike,
  type RpcPort,
} from '@node/rpc/port-rpc';
import { startScannerService } from './service';

/** Scratch dirs younger than this may belong to a scan that is still running elsewhere. */
const STARTUP_SWEEP_MIN_AGE_MS = 60_000;

interface ParentPortLike extends EventPortLike {
  once(
    event: 'message',
    listener: (event: { data: unknown; ports: EventPortLike[] }) => void,
  ): void;
}

function start(port: RpcPort): void {
  startScannerService({
    port,
    sweep: () => sweepScratchDirs({ minAgeMs: STARTUP_SWEEP_MIN_AGE_MS }),
  });
}

function main(): void {
  const parentPort = (process as unknown as { parentPort?: ParentPortLike }).parentPort;
  if (parentPort) {
    parentPort.once('message', (event) => {
      const transferred = event.ports[0];
      start(fromEventPort(transferred ?? parentPort));
    });
    return;
  }
  if (typeof process.send === 'function') {
    start(fromProcessIpc(process));
    process.on('disconnect', () => process.exit(0));
    return;
  }
  process.stderr.write('scanner: no parentPort and no IPC channel; nothing to serve\n');
  process.exitCode = 1;
}

main();
