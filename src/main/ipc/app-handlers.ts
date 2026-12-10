// dialog:pickDirectory, shell:openExternal, system:openPrivacySettings, system:quit and
// tools:status. The two outward-facing channels delegate to external-links.ts, which owns the
// allowlist.
// Registered by the composition root (CDU032a).
import path from 'node:path';
import type { App, BaseWindow, Dialog, Shell } from 'electron';
import type { ToolsStatus } from '@shared/contracts';
import { openExternal, openPrivacySettings } from '../external-links';
import type { IpcGateway } from './gateway';

export interface AppHandlerDeps {
  dialog: Pick<Dialog, 'showOpenDialog'>;
  shell: Pick<Shell, 'openExternal'>;
  /** The window the folder dialog attaches to; null shows it unattached. */
  getWindow: () => BaseWindow | null;
  tools: { status(): Promise<ToolsStatus> };
  /** Electron's `app`. quit() goes through before-quit, so the cleanup quit guard still applies. */
  app: Pick<App, 'quit'>;
}

export function registerAppHandlers(
  gateway: Pick<IpcGateway, 'registerHandler'>,
  deps: AppHandlerDeps,
): void {
  gateway.registerHandler('dialog:pickDirectory', async () => {
    const options = { properties: ['openDirectory' as const] };
    const win = deps.getWindow();
    const result = win
      ? await deps.dialog.showOpenDialog(win, options)
      : await deps.dialog.showOpenDialog(options);
    const picked = result.filePaths[0];
    if (result.canceled || picked === undefined || !path.isAbsolute(picked)) return { path: null };
    return { path: picked };
  });

  gateway.registerHandler('shell:openExternal', async ({ url }) => {
    try {
      return { opened: await openExternal(url, deps.shell) };
    } catch {
      return { opened: false };
    }
  });

  gateway.registerHandler('system:openPrivacySettings', async () => {
    try {
      return { opened: await openPrivacySettings(deps.shell) };
    } catch {
      return { opened: false };
    }
  });

  gateway.registerHandler('system:quit', () => {
    deps.app.quit();
    return { requested: true as const };
  });

  gateway.registerHandler('tools:status', () => deps.tools.status());
}
