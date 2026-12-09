// Agent-host utility process entry (spec 5.3). Under Electron, main forks this file with
// utilityProcess.fork and transfers a MessagePort in the first message; if none arrives, RPC runs
// over parentPort itself. Without parentPort (a plain `node` fork with an IPC channel) RPC runs
// over Node process IPC. Run directly with PROBE_FLAG and no channel at all, it runs the
// one-query agent probe (`npm run probe:agent`) instead.
import {
  fromEventPort,
  fromProcessIpc,
  type EventPortLike,
  type RpcPort,
} from '@node/rpc/port-rpc';
import { runAgentProbe } from './probe-agent';
import { startAgentHostService } from './service';

/** scripts/probe-agent.mjs finds the built bundle by this literal. */
export const PROBE_FLAG = '--cdu-probe-agent';

interface ParentPortLike extends EventPortLike {
  once(
    event: 'message',
    listener: (event: { data: unknown; ports: EventPortLike[] }) => void,
  ): void;
}

function start(port: RpcPort): void {
  startAgentHostService({ port });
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
  if (process.argv.includes(PROBE_FLAG)) {
    runAgentProbe().then(
      (code) => {
        process.exitCode = code;
      },
      (err: unknown) => {
        process.stderr.write(
          `probe:agent failed: ${err instanceof Error ? err.message : 'error'}\n`,
        );
        process.exitCode = 1;
      },
    );
    return;
  }
  process.stderr.write('agent-host: no parentPort and no IPC channel; nothing to serve\n');
  process.exitCode = 1;
}

main();
