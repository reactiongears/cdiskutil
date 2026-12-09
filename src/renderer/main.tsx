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
