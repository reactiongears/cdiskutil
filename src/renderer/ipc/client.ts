import { createContext, createElement, useContext, useState, type ReactNode } from 'react';
import { z } from 'zod';
import type { CduApi } from '@shared/contracts/ipc';
import { createFakeClient } from './fake-client';
import { scenarioFromSearch } from './scenarios';

// The app's strict CSP forbids `eval`, which zod 4 tries on the first object-schema parse.
// Must run before any renderer-side parse.
z.config({ jitless: true });

/** The renderer's whole view of the main process: the typed `window.cdu` bridge. */
export type CduClient = CduApi;

/** Latency for the browser-only dev server, so loading states are visible. */
const DEV_LATENCY_MS = 150;

/**
 * window.cdu when the preload exposed it; otherwise the fake when VITE_FAKE_IPC=1 (set by
 * `npm run dev:renderer`) or under tests; otherwise an error, never a silent fallback.
 */
export function resolveClient(): CduClient {
  if (typeof window !== 'undefined' && window.cdu) return window.cdu;
  const underTest = import.meta.env.MODE === 'test';
  if (underTest || import.meta.env.VITE_FAKE_IPC === '1') {
    const search = typeof window === 'undefined' ? '' : window.location.search;
    return createFakeClient({
      latencyMs: underTest ? 0 : DEV_LATENCY_MS,
      ...scenarioFromSearch(search),
    });
  }
  throw new Error('window.cdu is missing: the preload bridge did not load.');
}

const ClientContext = createContext<CduClient | null>(null);

export interface ClientProviderProps {
  /** Overrides resolveClient(); tests pass a fake built with the scenario they need. */
  client?: CduClient;
  children: ReactNode;
}

export function ClientProvider({ client, children }: ClientProviderProps): ReactNode {
  const [resolved] = useState<CduClient>(() => client ?? resolveClient());
  return createElement(ClientContext.Provider, { value: client ?? resolved }, children);
}

export function useClient(): CduClient {
  const client = useContext(ClientContext);
  if (!client) throw new Error('useClient must be used inside <ClientProvider>.');
  return client;
}
