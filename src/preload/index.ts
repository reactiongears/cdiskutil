// Sandboxed preload: bundled to one CJS file that imports only `electron` and the shared contracts.
// Exposes `window.cdu`, one named function per contract channel (never raw ipcRenderer).
// Invoke functions forward exactly one argument; main strict-parses it. Event subscriptions hand
// the listener the payload only (never the IpcRendererEvent) and return an unsubscribe function.
import { contextBridge, ipcRenderer } from 'electron';
import type { IpcRendererEvent } from 'electron';
import { IPC_EVENTS, IPC_INVOKE, type CduApi } from '@shared/contracts/ipc';

export type IpcRendererLike = Pick<typeof ipcRenderer, 'invoke' | 'on' | 'removeListener'>;

function capitalize(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

/** `scan:start` -> `scanStart`, matching CamelChannel in contracts/ipc.ts. */
function camelChannel(channel: string): string {
  const [head, tail] = channel.split(':');
  return `${head ?? ''}${capitalize(tail ?? '')}`;
}

export function buildCduApi(ipc: IpcRendererLike): CduApi {
  const api: Record<string, unknown> = {};

  for (const channel of Object.keys(IPC_INVOKE)) {
    api[camelChannel(channel)] = (args?: unknown) => ipc.invoke(channel, args);
  }

  for (const channel of Object.keys(IPC_EVENTS)) {
    api[`on${capitalize(camelChannel(channel))}`] = (listener: (payload: unknown) => void) => {
      if (typeof listener !== 'function') throw new TypeError('listener must be a function');
      const forward = (_event: IpcRendererEvent, payload: unknown) => listener(payload);
      ipc.on(channel, forward);
      let subscribed = true;
      return () => {
        if (!subscribed) return;
        subscribed = false;
        ipc.removeListener(channel, forward);
      };
    };
  }

  return Object.freeze(api) as unknown as CduApi;
}

contextBridge.exposeInMainWorld('cdu', buildCduApi(ipcRenderer));
