import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource-variable/inter';
import '@fontsource-variable/jetbrains-mono';
import { App } from './app';
import { ClientProvider, resolveClient } from './ipc/client';
import { guardClient } from './ipc/guard-client';
import './styles/tokens.css';
import './styles/global.css';

// Created once: a stable client identity keeps the scan subscription from resubscribing.
// In Electron this is the preload's window.cdu. resolveClient() reaches the scenario fake only when
// VITE_FAKE_IPC is set (`npm run dev:renderer`) or under tests; both are compile-time constants, and
// the electron-vite renderer build drops the fake modules, so a production bundle carries no
// fake-client code (asserted by src/main/__tests__/smoke-e2e.test.ts).
const client = guardClient(resolveClient());

const container = document.getElementById('root');
if (!container) throw new Error('Missing #root element');

createRoot(container).render(
  <StrictMode>
    <ClientProvider client={client}>
      <App />
    </ClientProvider>
  </StrictMode>,
);
