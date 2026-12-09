import { resolve } from 'node:path';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'electron-vite';
import { aliases } from './vite.aliases';

/** The renderer's scenario fake; see the renderer build's treeshake option. */
const FAKE_IPC_MODULES =
  /[\\/]src[\\/]renderer[\\/]ipc[\\/](?:fake-client|fixtures|scenarios)\.ts$/;

// One config for main, preload and renderer.
// Utility entries (scanner, agent host) are not listed here: src/main/utility/entries.ts
// imports them with `?modulePath` and electron-vite builds them as separate bundles.
// Mode "smoke" is used by `npm run smoke` / `smoke:selftest` (see src/main/index.ts).
export default defineConfig({
  main: {
    resolve: { alias: aliases },
    build: {
      outDir: 'out/main',
      rollupOptions: { input: { index: resolve(import.meta.dirname, 'src/main/index.ts') } },
    },
  },
  preload: {
    resolve: { alias: aliases },
    build: {
      outDir: 'out/preload',
      // sandbox: true needs one self-contained CommonJS preload; only `electron` stays external.
      externalizeDeps: false,
      isolatedEntries: true,
      rollupOptions: {
        input: { index: resolve(import.meta.dirname, 'src/preload/index.ts') },
        external: ['electron'],
        output: { format: 'cjs', entryFileNames: '[name].cjs' },
      },
    },
  },
  renderer: {
    root: resolve(import.meta.dirname, 'src/renderer'),
    resolve: { alias: aliases },
    plugins: [react()],
    build: {
      outDir: resolve(import.meta.dirname, 'out/renderer'),
      emptyOutDir: true,
      // The CSP has font-src 'self' (no data:), so small font subsets must stay separate files.
      assetsInlineLimit: 0,
      rollupOptions: {
        input: { index: resolve(import.meta.dirname, 'src/renderer/index.html') },
        // The scenario fake (fake-client, its fixtures and scenarios) is reachable only behind the
        // VITE_FAKE_IPC / test-mode checks in ipc/client.ts. Those modules have no side effects that
        // matter at load time, so nothing of them may survive when the checks are false: a
        // production renderer bundle contains no fake-client code (smoke-e2e.test.ts asserts it).
        treeshake: { moduleSideEffects: [{ test: FAKE_IPC_MODULES, sideEffects: false }] },
      },
    },
  },
});
