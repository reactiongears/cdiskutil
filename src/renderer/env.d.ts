/// <reference types="vite/client" />
import type { CduApi } from '@shared/contracts/ipc';

declare global {
  interface Window {
    /** Exposed by the preload script; absent in a plain browser (see ipc/client.ts). */
    cdu?: CduApi;
  }

  interface ImportMetaEnv {
    /** "1" makes the renderer use the scenario-driven fake client (set by vite.renderer.config.ts). */
    readonly VITE_FAKE_IPC?: string;
  }
}
