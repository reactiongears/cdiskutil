import { BrowserWindow } from 'electron';
import type { Session, WebContents, WebPreferences } from 'electron';
import { APP_ENTRY_URL } from './app-protocol';

/** Spec 5.4 flags. Nothing else is set so the defaults of a hardened Electron stay in force. */
export function buildWebPreferences(preloadPath: string): WebPreferences {
  return {
    preload: preloadPath,
    contextIsolation: true,
    sandbox: true,
    nodeIntegration: false,
    webSecurity: true,
    allowRunningInsecureContent: false,
    webviewTag: false,
  };
}

type HardenableContents = Pick<WebContents, 'on' | 'setWindowOpenHandler'>;

/** Denies every renderer-initiated navigation, popup and <webview> attach. */
export function hardenWebContents(contents: HardenableContents): void {
  contents.on('will-navigate', (event) => event.preventDefault());
  contents.on('will-attach-webview', (event) => event.preventDefault());
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
}

/** Denies every permission request and permission check on the session. */
export function hardenSession(
  ses: Pick<Session, 'setPermissionRequestHandler' | 'setPermissionCheckHandler'>,
): void {
  ses.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  ses.setPermissionCheckHandler(() => false);
}

export interface RendererUrlOptions {
  isPackaged: boolean;
  /** import.meta.env.DEV of the main bundle. */
  isDev: boolean;
  /** process.env.ELECTRON_RENDERER_URL (set by electron-vite dev). */
  devUrl: string | undefined;
}

/**
 * The packaged bundle over app:// unless this is an unpackaged dev build with a loopback
 * http dev server URL. A packaged app never loads the dev server, whatever the env says.
 */
export function resolveRendererUrl({ isPackaged, isDev, devUrl }: RendererUrlOptions): string {
  if (isPackaged || !isDev || !devUrl) return APP_ENTRY_URL;
  try {
    const url = new URL(devUrl);
    const loopback = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
    if (url.protocol === 'http:' && loopback && url.username === '' && url.password === '') {
      return url.href;
    }
  } catch {
    // fall through to the bundle
  }
  return APP_ENTRY_URL;
}

export interface CreateMainWindowOptions {
  preloadPath: string;
  rendererUrl: string;
  /** Show on ready-to-show. */
  show?: boolean;
}

export function createMainWindow({
  preloadPath,
  rendererUrl,
  show = true,
}: CreateMainWindowOptions): BrowserWindow {
  const win = new BrowserWindow({
    width: 1200,
    height: 800,
    show: false,
    backgroundColor: '#16171C',
    webPreferences: buildWebPreferences(preloadPath),
  });
  hardenWebContents(win.webContents);
  if (show) win.once('ready-to-show', () => win.show());
  void win.loadURL(rendererUrl);
  return win;
}
