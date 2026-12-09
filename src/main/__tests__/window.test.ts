import { describe, expect, it, vi } from 'vitest';
import { APP_ENTRY_URL } from '../app-protocol';
import {
  FULL_DISK_ACCESS_URL,
  normalizeExternalUrl,
  openExternal,
  openPrivacySettings,
} from '../external-links';
import {
  buildWebPreferences,
  createMainWindow,
  hardenSession,
  hardenWebContents,
  resolveRendererUrl,
} from '../window';

const fakes = vi.hoisted(() => {
  type Handler = (...args: unknown[]) => unknown;
  class FakeWebContents {
    listeners = new Map<string, Handler[]>();
    windowOpenHandler: Handler | null = null;
    on(name: string, fn: Handler) {
      this.listeners.set(name, [...(this.listeners.get(name) ?? []), fn]);
      return this;
    }
    setWindowOpenHandler(fn: Handler) {
      this.windowOpenHandler = fn;
    }
    emit(name: string, ...args: unknown[]) {
      for (const fn of this.listeners.get(name) ?? []) fn(...args);
    }
  }
  const windows: { options: unknown; loaded: string[]; webContents: FakeWebContents }[] = [];
  class FakeBrowserWindow {
    webContents = new FakeWebContents();
    loaded: string[] = [];
    constructor(public options: unknown) {
      windows.push(this);
    }
    once() {}
    show() {}
    loadURL(url: string) {
      this.loaded.push(url);
      return Promise.resolve();
    }
  }
  return { FakeWebContents, FakeBrowserWindow, windows };
});

vi.mock('electron', () => ({ BrowserWindow: fakes.FakeBrowserWindow }));

const SPEC_FLAGS = {
  contextIsolation: true,
  sandbox: true,
  nodeIntegration: false,
  webSecurity: true,
  allowRunningInsecureContent: false,
  webviewTag: false,
};

describe('buildWebPreferences', () => {
  it('equals the spec 5.4 flags plus the preload path', () => {
    expect(buildWebPreferences('/app/preload/index.cjs')).toEqual({
      preload: '/app/preload/index.cjs',
      ...SPEC_FLAGS,
    });
  });
});

describe('hardenWebContents', () => {
  it('denies navigation, webview attach and window.open', () => {
    const wc = new fakes.FakeWebContents();
    hardenWebContents(wc as never);

    for (const name of ['will-navigate', 'will-attach-webview']) {
      const ev = { preventDefault: vi.fn() };
      wc.emit(name, ev, { url: 'https://evil.example/' });
      expect(ev.preventDefault).toHaveBeenCalledTimes(1);
    }
    for (const url of ['https://github.com/', 'app://bundle/index.html', 'about:blank']) {
      expect(wc.windowOpenHandler?.({ url })).toEqual({ action: 'deny' });
    }
  });
});

describe('hardenSession', () => {
  it('denies every permission request and check', () => {
    let request: ((...a: unknown[]) => void) | null = null;
    let check: ((...a: unknown[]) => boolean) | null = null;
    hardenSession({
      setPermissionRequestHandler: (fn: never) => void (request = fn),
      setPermissionCheckHandler: (fn: never) => void (check = fn),
    } as never);

    for (const permission of [
      'media',
      'notifications',
      'openExternal',
      'clipboard-read',
      'fileSystem',
    ]) {
      const callback = vi.fn();
      request!({}, permission, callback, {});
      expect(callback).toHaveBeenCalledWith(false);
      expect(check!({}, permission, 'app://bundle', {})).toBe(false);
    }
  });
});

describe('resolveRendererUrl', () => {
  const dev = 'http://localhost:5173/';

  it('uses the dev server only when unpackaged, DEV and the URL is set', () => {
    expect(resolveRendererUrl({ isPackaged: false, isDev: true, devUrl: dev })).toBe(dev);
  });

  it.each([
    ['packaged, even with DEV and a URL', { isPackaged: true, isDev: true, devUrl: dev }],
    ['not DEV', { isPackaged: false, isDev: false, devUrl: dev }],
    ['no URL', { isPackaged: false, isDev: true, devUrl: undefined }],
    ['non-loopback host', { isPackaged: false, isDev: true, devUrl: 'http://evil.example:5173/' }],
    ['non-http scheme', { isPackaged: false, isDev: true, devUrl: 'file:///tmp/index.html' }],
    ['garbage', { isPackaged: false, isDev: true, devUrl: 'not a url' }],
  ])('falls back to the app:// bundle when %s', (_name, opts) => {
    expect(resolveRendererUrl(opts)).toBe(APP_ENTRY_URL);
  });
});

describe('createMainWindow', () => {
  it('builds the window with the hardened preferences and loads the renderer URL', () => {
    fakes.windows.length = 0;
    createMainWindow({ preloadPath: '/p.cjs', rendererUrl: APP_ENTRY_URL });
    const [win] = fakes.windows;
    expect(win?.options).toMatchObject({
      show: false,
      webPreferences: { preload: '/p.cjs', ...SPEC_FLAGS },
    });
    expect(win?.loaded).toEqual([APP_ENTRY_URL]);
    expect(win?.webContents.windowOpenHandler?.({ url: 'https://x/' })).toEqual({ action: 'deny' });
    expect(win?.webContents.listeners.get('will-navigate')).toHaveLength(1);
  });
});

describe('external links', () => {
  it('accepts https URLs on an allowlisted host', async () => {
    const shell = { openExternal: vi.fn(async () => {}) };
    expect(await openExternal('https://github.com/anthropics', shell)).toBe(true);
    expect(shell.openExternal).toHaveBeenCalledWith('https://github.com/anthropics', {
      activate: true,
    });
    expect(normalizeExternalUrl('https://docs.docker.com/engine/')).toBe(
      'https://docs.docker.com/engine/',
    );
  });

  it.each([
    'http://github.com/',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'data:text/html,hi',
    'app://bundle/index.html',
    'x-apple.systempreferences:com.apple.preference.security',
    'https://example.com/',
    'https://gist.github.com/',
    'https://github.com.evil.example/',
    'https://evilgithub.com/',
    'https://github.com./',
    'https://github.com@evil.example/',
    'https://evil.example@github.com/',
    'https://user:pass@github.com/',
    'https://github.com:8443/',
    'https://xn--gthub-n4a.com/',
    '//github.com/',
    'github.com',
    '',
  ])('rejects %s', async (url) => {
    const shell = { openExternal: vi.fn(async () => {}) };
    expect(normalizeExternalUrl(url)).toBeNull();
    expect(await openExternal(url, shell)).toBe(false);
    expect(shell.openExternal).not.toHaveBeenCalled();
  });

  it('openPrivacySettings opens only the Full Disk Access pane', async () => {
    const shell = { openExternal: vi.fn(async () => {}) };
    expect(await openPrivacySettings(shell)).toBe(true);
    expect(shell.openExternal).toHaveBeenCalledTimes(1);
    expect(shell.openExternal).toHaveBeenCalledWith(FULL_DISK_ACCESS_URL, { activate: true });
    expect(FULL_DISK_ACCESS_URL).toBe(
      'x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles',
    );
  });
});
