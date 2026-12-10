import { describe, expect, it, vi } from 'vitest';
import type { InvokeChannel, ToolsStatus } from '@shared/contracts';
import type { CommandResult } from '@node/exec/exec-core';
import type { ToolLocatorDeps } from '@node/tool-locator';
import { FULL_DISK_ACCESS_URL } from '../../external-links';
import { createToolProvider } from '../../tool-provider';
import { registerAppHandlers, type AppHandlerDeps } from '../app-handlers';

type Handler = (args: never) => unknown;

function setup(overrides: Partial<AppHandlerDeps> = {}) {
  const handlers = new Map<string, Handler>();
  const gateway = {
    registerHandler: (channel: InvokeChannel, handler: Handler) =>
      void handlers.set(channel, handler),
  };
  const dialog = { showOpenDialog: vi.fn() };
  const shell = { openExternal: vi.fn(async () => undefined) };
  const tools = { status: vi.fn(async (): Promise<ToolsStatus> => notFoundStatus()) };
  const getWindow = vi.fn(() => null);
  const app = { quit: vi.fn() };
  registerAppHandlers(gateway as never, {
    dialog: dialog as never,
    shell: shell as never,
    getWindow,
    tools,
    app,
    ...overrides,
  });
  const call = (channel: InvokeChannel, args?: unknown) =>
    Promise.resolve((handlers.get(channel) as Handler)(args as never));
  return { handlers, dialog, shell, tools, getWindow, app, call };
}

function notFoundStatus(): ToolsStatus {
  const missing = { found: false, path: null, version: null, compatible: false };
  return { git: missing, docker: missing, claude: missing };
}

describe('registerAppHandlers', () => {
  it('registers exactly the five app channels', () => {
    const { handlers } = setup();
    expect([...handlers.keys()].sort()).toEqual([
      'dialog:pickDirectory',
      'shell:openExternal',
      'system:openPrivacySettings',
      'system:quit',
      'tools:status',
    ]);
  });

  describe('dialog:pickDirectory', () => {
    it('returns null when the dialog is cancelled', async () => {
      const { call, dialog } = setup();
      dialog.showOpenDialog.mockResolvedValue({ canceled: true, filePaths: [] });
      await expect(call('dialog:pickDirectory')).resolves.toEqual({ path: null });
    });

    it('returns null when nothing was picked even if not flagged as cancelled', async () => {
      const { call, dialog } = setup();
      dialog.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [] });
      await expect(call('dialog:pickDirectory')).resolves.toEqual({ path: null });
    });

    it('returns the picked directory and asks for a directory chooser', async () => {
      const { call, dialog } = setup();
      dialog.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: ['/Users/me/dev'] });
      await expect(call('dialog:pickDirectory')).resolves.toEqual({ path: '/Users/me/dev' });
      expect(dialog.showOpenDialog).toHaveBeenCalledWith({ properties: ['openDirectory'] });
    });

    it('attaches the dialog to the main window when there is one', async () => {
      const win = { id: 1 };
      const { call, dialog } = setup({ getWindow: () => win as never });
      dialog.showOpenDialog.mockResolvedValue({ canceled: true, filePaths: [] });
      await call('dialog:pickDirectory');
      expect(dialog.showOpenDialog).toHaveBeenCalledWith(win, { properties: ['openDirectory'] });
    });

    it('never hands a relative path to the renderer', async () => {
      const { call, dialog } = setup();
      dialog.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: ['relative/dir'] });
      await expect(call('dialog:pickDirectory')).resolves.toEqual({ path: null });
    });
  });

  describe('shell:openExternal', () => {
    it('opens an allowlisted https url through external-links', async () => {
      const { call, shell } = setup();
      await expect(call('shell:openExternal', { url: 'https://github.com/a/b' })).resolves.toEqual({
        opened: true,
      });
      expect(shell.openExternal).toHaveBeenCalledWith('https://github.com/a/b', { activate: true });
    });

    it('refuses a host that is not allowlisted without calling the shell', async () => {
      const { call, shell } = setup();
      await expect(
        call('shell:openExternal', { url: 'https://github.com.evil.example/x' }),
      ).resolves.toEqual({ opened: false });
      expect(shell.openExternal).not.toHaveBeenCalled();
    });

    it('reports opened:false when the shell rejects', async () => {
      const { call, shell } = setup();
      shell.openExternal.mockRejectedValue(new Error('no handler'));
      await expect(call('shell:openExternal', { url: 'https://claude.ai/' })).resolves.toEqual({
        opened: false,
      });
    });
  });

  describe('system:openPrivacySettings', () => {
    it('opens the Full Disk Access pane through external-links', async () => {
      const { call, shell } = setup();
      await expect(call('system:openPrivacySettings')).resolves.toEqual({ opened: true });
      expect(shell.openExternal).toHaveBeenCalledWith(FULL_DISK_ACCESS_URL, { activate: true });
    });

    it('reports opened:false when the shell rejects', async () => {
      const { call, shell } = setup();
      shell.openExternal.mockRejectedValue(new Error('denied'));
      await expect(call('system:openPrivacySettings')).resolves.toEqual({ opened: false });
    });
  });

  describe('system:quit', () => {
    it('asks the app to quit, once, and says it was requested', async () => {
      const { call, app } = setup();
      await expect(call('system:quit')).resolves.toEqual({ requested: true });
      expect(app.quit).toHaveBeenCalledTimes(1);
    });

    it('lets a throwing app.quit() surface as an error for the gateway to map', () => {
      const { call, app } = setup();
      app.quit.mockImplementation(() => {
        throw new Error('a before-quit listener threw');
      });
      expect(() => call('system:quit')).toThrow('a before-quit listener threw');
    });
  });

  describe('tools:status', () => {
    it('returns what the tool provider reports', async () => {
      const status: ToolsStatus = {
        git: { found: true, path: '/usr/bin/git', version: '2.47.1', compatible: true },
        docker: { found: false, path: null, version: null, compatible: false },
        claude: {
          found: true,
          path: '/usr/local/bin/claude',
          version: '2.1.400',
          compatible: true,
        },
      };
      const { call, tools } = setup();
      tools.status.mockResolvedValue(status);
      await expect(call('tools:status')).resolves.toEqual(status);
    });
  });
});

// tools:status end to end through a real ToolLocator over fake file system and process deps.
describe('tools:status through ToolLocator', () => {
  const HOME = '/Users/me';
  const FILES: Record<string, string> = {
    '/opt/homebrew/bin/git': 'git version 2.47.1\n',
    '/usr/local/bin/docker': 'Docker version 27.4.0, build abc\n',
  };

  function locatorDeps(claudeVersion: string): Partial<ToolLocatorDeps> {
    const files: Record<string, string> = {
      ...FILES,
      '/usr/local/bin/claude': `${claudeVersion} (Claude Code)\n`,
    };
    const result = (stdout: string, exitCode = 0): CommandResult => ({
      exitCode,
      stdout,
      stderr: '',
      timedOut: false,
    });
    return {
      home: HOME,
      uid: 501,
      shell: '/bin/zsh',
      tmpDirs: ['/tmp'],
      realpath: async (p) => {
        if (!(p in files)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        return p;
      },
      stat: async () => ({ isFile: () => true, uid: 501, mode: 0o755 }),
      exec: async (binary: string, argv: readonly string[]) => {
        if (argv[0] === '--version') return result(files[binary] ?? '', files[binary] ? 0 : 1);
        return result('', 1); // xcode-select and the login-shell probe
      },
    };
  }

  async function statusFor(claudeVersion: string): Promise<ToolsStatus> {
    const provider = createToolProvider({
      getScannedRoots: () => [],
      locatorDeps: locatorDeps(claudeVersion),
    });
    const { call } = setup({ tools: provider });
    return (await call('tools:status')) as ToolsStatus;
  }

  it('returns resolved paths, versions and a compatible claude', async () => {
    const status = await statusFor('2.1.400');
    expect(status.git).toEqual({
      found: true,
      path: '/opt/homebrew/bin/git',
      version: '2.47.1',
      compatible: true,
    });
    expect(status.docker).toEqual({
      found: true,
      path: '/usr/local/bin/docker',
      version: '27.4.0',
      compatible: true,
    });
    expect(status.claude).toEqual({
      found: true,
      path: '/usr/local/bin/claude',
      version: '2.1.400',
      compatible: true,
      requiredVersion: '2.1.311',
      recommendedVersion: '2.1.337',
    });
  });

  it('flags a claude CLI older than the minimum as incompatible', async () => {
    const status = await statusFor('2.0.9');
    expect(status.claude).toMatchObject({
      found: true,
      version: '2.0.9',
      compatible: false,
      requiredVersion: '2.1.311',
    });
  });

  it('accepts the tested minimum claude CLI', async () => {
    const status = await statusFor('2.1.311');
    expect(status.claude).toMatchObject({ version: '2.1.311', compatible: true });
  });
});
