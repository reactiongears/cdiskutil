/// <reference types="electron-vite/node" />
import { mkdirSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  MessageChannelMain,
  net,
  protocol,
  session,
  shell,
  utilityProcess,
} from 'electron';
import { registerAppProtocol, registerAppSchemePrivileges } from './app-protocol';
import { compose, type Composition } from './compose';
import { readDevOverrides, type DevOverrides } from './dev-overrides';
import { createIpcGateway } from './ipc/gateway';
import { runSelftest } from './selftest';
import { computeInstallId } from './settings/install-id';
import { UTILITY_ENTRIES } from './utility/entries';
import { createElectronUtilityDeps } from './utility/utility-host';
import { createMainWindow, hardenSession, hardenWebContents, resolveRendererUrl } from './window';

// Thin Electron entry. The services are composed in compose.ts; this file only supplies the real
// Electron objects, the dev-only overrides and the window.

const PRELOAD_PATH = join(import.meta.dirname, '../preload/index.cjs');
const RENDERER_BUNDLE_DIR = join(import.meta.dirname, '../renderer');

// Dev-only overrides. Read only in dev and in the smoke build mode, and never by a packaged app;
// the production bundle drops this block and the code behind it.
let devOverrides: DevOverrides = {};
if (import.meta.env.DEV || import.meta.env.MODE === 'smoke') {
  devOverrides = readDevOverrides(process.env, { isPackaged: app.isPackaged });
}

// The self-test (CDU_SELFTEST=1, a dev override) hides the window and skips the single-instance
// lock. It is unreachable in a packaged app: readDevOverrides ignores it there, and the
// isPackaged check below holds even if a smoke-mode bundle were ever packaged.
const selftest = devOverrides.selftest === true && !app.isPackaged;

// Must happen before 'ready'.
if (devOverrides.userDataDir !== undefined) {
  mkdirSync(devOverrides.userDataDir, { recursive: true, mode: 0o700 });
  app.setPath('userData', devOverrides.userDataDir);
} else if (selftest) {
  // The self-test never touches the real cache.
  const dir = join(tmpdir(), 'cdu-selftest-userdata');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  app.setPath('userData', dir);
}

// The self-test never reads the user's repositories: it runs with an empty home (the scanner also
// discovers repos from the Claude project logs under HOME) and, without a fixture, scans an empty
// directory instead of the saved dev roots.
let selftestRoots: string[] | undefined;
if (selftest) {
  const home = join(tmpdir(), 'cdu-selftest-home');
  mkdirSync(home, { recursive: true, mode: 0o700 });
  process.env['HOME'] = home;
  if (devOverrides.devRoots === undefined) {
    const dir = join(tmpdir(), 'cdu-selftest-roots');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    selftestRoots = [dir];
  }
}

const rendererUrl = resolveRendererUrl({
  isPackaged: app.isPackaged,
  isDev: import.meta.env.DEV,
  devUrl: process.env['ELECTRON_RENDERER_URL'],
});

let mainWindow: BrowserWindow | null = null;
let composition: Composition | null = null;

const gateway = createIpcGateway({
  ipcMain,
  getMainWebContents: () => mainWindow?.webContents ?? null,
  rendererUrl,
  validateOutputs: !app.isPackaged,
});

function openMainWindow(): BrowserWindow {
  const win = createMainWindow({ preloadPath: PRELOAD_PATH, rendererUrl, show: !selftest });
  mainWindow = win;
  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null;
  });
  return win;
}

function start(): void {
  // Must happen before 'ready'.
  registerAppSchemePrivileges(protocol);

  // Every webContents ever created (main window, devtools, anything else) gets the same denials.
  app.on('web-contents-created', (_event, contents) => hardenWebContents(contents));

  app.on('second-instance', () => {
    if (mainWindow === null) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });

  app.on('will-quit', () => composition?.dispose());
  app.on('window-all-closed', () => {
    app.quit();
  });

  const utilityDeps = createElectronUtilityDeps({ utilityProcess, MessageChannelMain });

  void app
    .whenReady()
    .then(() => {
      hardenSession(session.defaultSession);
      registerAppProtocol(protocol, RENDERER_BUNDLE_DIR);

      composition = compose({
        userDataDir: app.getPath('userData'),
        homeDir: homedir(),
        gateway,
        app,
        dialog,
        shell,
        getWindow: () => mainWindow,
        utilityDeps,
        entries: UTILITY_ENTRIES,
        ...(app.isPackaged
          ? (() => {
              const installId = computeInstallId(process.execPath, app.getVersion());
              return installId === undefined ? {} : { installId };
            })()
          : {}),
        ...((devOverrides.devRoots ?? selftestRoots) === undefined
          ? {}
          : { devRoots: devOverrides.devRoots ?? selftestRoots }),
      });

      const win = openMainWindow();
      if (selftest) {
        void runSelftest({
          app,
          window: win,
          net,
          scanner: { entryPath: UTILITY_ENTRIES.scanner, deps: utilityDeps },
          // Only with CDU_DEV_ROOTS (dev and smoke builds): drive the app over that fixture.
          ...(devOverrides.devRoots === undefined
            ? {}
            : {
                fixture: {
                  devRoots: devOverrides.devRoots,
                  screenshotDir: join(import.meta.dirname, '../../docs/screenshots'),
                },
              }),
        });
        return;
      }
      app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) openMainWindow();
      });
    })
    .catch((err: unknown) => {
      console.error('[main] startup failed:', err instanceof Error ? err.message : String(err));
      app.exit(1);
    });
}

// The self-test runs next to a normal instance; everything else is single-instance.
if (selftest || app.requestSingleInstanceLock()) {
  start();
} else {
  app.quit();
}
