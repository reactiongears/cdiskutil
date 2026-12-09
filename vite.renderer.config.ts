import { resolve } from 'node:path';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { aliases } from './vite.aliases';

// Serves the renderer in a plain browser (`npm run dev:renderer`) with no Electron: window.cdu
// does not exist there, so the fake IPC client takes over. Pick a scenario with
// `?scenario=<name>` (see src/renderer/ipc/scenarios.ts).
export default defineConfig({
  root: resolve(import.meta.dirname, 'src/renderer'),
  resolve: { alias: aliases },
  plugins: [react()],
  define: { 'import.meta.env.VITE_FAKE_IPC': JSON.stringify('1') },
  server: { host: '127.0.0.1' },
});
