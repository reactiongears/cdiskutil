/// <reference types="electron-vite/node" />
import { join } from 'node:path';
import {
  app,
  BrowserWindow,
  ipcMain,
  MessageChannelMain,
  net,
  protocol,
  session,
  utilityProcess,
} from 'electron';
import { registerAppProtocol, registerAppSchemePrivileges } from './app-protocol';
import { createIpcGateway } from './ipc/gateway';
import { runSelftest } from './selftest';
import { UTILITY_ENTRIES } from './utility/entries';
import { createElectronUtilityDeps } from './utility/utility-host';
import { createMainWindow, hardenSession, hardenWebContents, resolveRendererUrl } from './window';

// Composition root (window hardening, app:// and the IPC gateway: CDU018). Handlers are registered
// on `gateway` by CDU032a.

const PRELOAD_PATH = join(import.meta.dirname, '../preload/index.cjs');
const RENDERER_BUNDLE_DIR = join(import.meta.dirname, '../renderer');
const selftest = process.env['CDU_SELFTEST'] === '1';

const rendererUrl = resolveRendererUrl({
  isPackaged: app.isPackaged,
  isDev: import.meta.env.DEV,
  devUrl: process.env['ELECTRON_RENDERER_URL'],
});

let mainWindow: BrowserWindow | null = null;

export const gateway = createIpcGateway({
  ipcMain,
  getMainWebContents: () => mainWindow?.webContents ?? null,
  rendererUrl,
  validateOutputs: !app.isPackaged,
});

// Must happen before 'ready'.
registerAppSchemePrivileges(protocol);

// Every webContents ever created (main window, devtools, anything else) gets the same denials.
app.on('web-contents-created', (_event, contents) => hardenWebContents(contents));

function openMainWindow(): BrowserWindow {
  const win = createMainWindow({ preloadPath: PRELOAD_PATH, rendererUrl, show: !selftest });
  mainWindow = win;
  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null;
  });
  return win;
}

void app.whenReady().then(() => {
  hardenSession(session.defaultSession);
  registerAppProtocol(protocol, RENDERER_BUNDLE_DIR);

  const win = openMainWindow();
  if (selftest) {
    void runSelftest({
      app,
      window: win,
      net,
      scanner: {
        entryPath: UTILITY_ENTRIES.scanner,
        deps: createElectronUtilityDeps({ utilityProcess, MessageChannelMain }),
      },
    });
    return;
  }
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) openMainWindow();
  });
});

app.on('window-all-closed', () => {
  app.quit();
});
