import { mkdtempSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IPC_INVOKE, type EventChannel, type InvokeChannel } from '@shared/contracts';
import { compose, type Composition, type ComposeOptions } from '../compose';
import { DB_FILE_NAME } from '../cache/cache-store';
import { readDevOverrides } from '../dev-overrides';

const made: Composition[] = [];
const tempDirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function setup(overrides: Partial<ComposeOptions> = {}) {
  const registered: string[] = [];
  const emitted: { channel: EventChannel; payload: unknown }[] = [];
  const gateway = {
    registerHandler: (channel: InvokeChannel) => void registered.push(channel),
    emit: (channel: EventChannel, payload: unknown) => {
      emitted.push({ channel, payload });
      return true;
    },
  };
  const listeners: ((event: { preventDefault(): void }) => void)[] = [];
  const app = {
    on: (_event: 'before-quit', listener: (event: { preventDefault(): void }) => void) =>
      void listeners.push(listener),
    removeListener: (
      _event: 'before-quit',
      listener: (event: { preventDefault(): void }) => void,
    ) => {
      const i = listeners.indexOf(listener);
      if (i >= 0) listeners.splice(i, 1);
    },
    quit: vi.fn(),
  };
  const noFork = () => {
    throw new Error('a utility process must not be forked during composition');
  };
  const options: ComposeOptions = {
    userDataDir: tempDir('cdu-compose-ud-'),
    homeDir: tempDir('cdu-compose-home-'),
    gateway: gateway as never,
    app,
    dialog: { showOpenDialog: vi.fn() } as never,
    shell: { openExternal: vi.fn() } as never,
    getWindow: () => null,
    utilityDeps: { fork: noFork, createChannel: noFork },
    entries: { scanner: '/nonexistent/scanner.js', agentHost: '/nonexistent/agent-host.js' },
    locatorDeps: {
      realpath: async () => {
        throw new Error('ENOENT');
      },
      stat: async () => {
        throw new Error('ENOENT');
      },
      exec: async () => ({ exitCode: 1, stdout: '', stderr: '', timedOut: false }),
    },
    ...overrides,
  };
  const composition = compose(options);
  made.push(composition);
  return { composition, options, registered, emitted, listeners };
}

afterEach(async () => {
  for (const composition of made.splice(0)) composition.dispose();
  // The override directories are created once per describe and live until the file ends.
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('compose: channel registration', () => {
  it('registers every channel in the contracts map exactly once, and nothing else', () => {
    const { registered } = setup();
    const expected = Object.keys(IPC_INVOKE).sort();
    expect([...registered].sort()).toEqual(expected);
    expect(new Set(registered).size).toBe(registered.length);
  });
});

describe('compose: before-quit guard', () => {
  it('blocks before-quit while a cleanup run is active and allows it otherwise', () => {
    const { composition, listeners } = setup();
    expect(listeners).toHaveLength(1);
    const isRunning = vi.spyOn(composition.executor, 'isRunning');
    const quit = (): boolean => {
      const event = { preventDefault: vi.fn() };
      for (const listener of listeners) listener(event);
      return event.preventDefault.mock.calls.length > 0;
    };

    isRunning.mockReturnValue(true);
    expect(quit()).toBe(true);
    isRunning.mockReturnValue(false);
    expect(quit()).toBe(false);
  });

  it('removes the guard on dispose', () => {
    const { composition, listeners } = setup();
    composition.dispose();
    expect(listeners).toHaveLength(0);
  });
});

describe('compose: userData and agent working directory', () => {
  it('creates the empty agent cwd under userData with mode 0700', async () => {
    const { composition, options } = setup();
    await composition.ready;
    const cwd = path.join(options.userDataDir, 'agent-empty-cwd');
    expect(statSync(cwd).isDirectory()).toBe(true);
    expect(statSync(cwd).mode & 0o777).toBe(0o700);
  });

  it('keeps the cache database under the given userData directory', () => {
    const { options } = setup();
    expect(statSync(path.join(options.userDataDir, DB_FILE_NAME)).isFile()).toBe(true);
  });
});

describe('dev overrides', () => {
  let userDataOverride = '';
  let rootsOverride = '';
  let env: Record<string, string> = {};
  beforeEach(() => {
    userDataOverride = tempDir('cdu-override-ud-');
    rootsOverride = tempDir('cdu-override-root-');
    env = { CDU_USER_DATA_DIR: userDataOverride, CDU_DEV_ROOTS: rootsOverride };
  });

  it('are read when the app is not packaged', () => {
    expect(readDevOverrides(env, { isPackaged: false })).toEqual({
      userDataDir: userDataOverride,
      devRoots: [rootsOverride],
    });
  });

  it('are both ignored when app.isPackaged is true', () => {
    expect(readDevOverrides(env, { isPackaged: true })).toEqual({});
  });

  it('read CDU_SELFTEST=1 only when the app is not packaged', () => {
    expect(readDevOverrides({ CDU_SELFTEST: '1' }, { isPackaged: false })).toEqual({
      selftest: true,
    });
    expect(readDevOverrides({ CDU_SELFTEST: '1' }, { isPackaged: true })).toEqual({});
    expect(readDevOverrides({ CDU_SELFTEST: 'true' }, { isPackaged: false })).toEqual({});
  });

  it('the entry reaches the self-test only through the dev overrides and !app.isPackaged', () => {
    const entry = readFileSync(path.join(import.meta.dirname, '../index.ts'), 'utf8');
    // No direct env read that a packaged (production-mode) bundle would still honour.
    expect(entry).not.toMatch(/env(?:\[['"]|\.)CDU_SELFTEST/);
    expect(entry).toMatch(/const selftest = devOverrides\.selftest === true && !app\.isPackaged;/);
    // The overrides themselves are read only in dev and smoke builds, never when packaged.
    expect(entry).toMatch(
      /if \(import\.meta\.env\.DEV \|\| import\.meta\.env\.MODE === 'smoke'\) \{\n\s+devOverrides = readDevOverrides\(process\.env, \{ isPackaged: app\.isPackaged \}\);/,
    );
  });

  it('ignores relative paths', () => {
    expect(
      readDevOverrides({ CDU_USER_DATA_DIR: 'rel', CDU_DEV_ROOTS: 'a:b' }, { isPackaged: false }),
    ).toEqual({});
  });

  it('a packaged composition uses the regular userData and the stored dev roots', () => {
    const regular = tempDir('cdu-regular-ud-');
    const overrides = readDevOverrides(env, { isPackaged: true });
    const { composition } = setup({
      userDataDir: overrides.userDataDir ?? regular,
      ...(overrides.devRoots === undefined ? {} : { devRoots: overrides.devRoots }),
    });
    expect(composition.settings.get().devRoots).toEqual([]);
    expect(statSync(path.join(regular, DB_FILE_NAME)).isFile()).toBe(true);
    expect(() => statSync(path.join(userDataOverride, DB_FILE_NAME))).toThrow();
  });

  it('an unpackaged composition scans the override roots instead of the stored ones', () => {
    const overrides = readDevOverrides(env, { isPackaged: false });
    const { composition } = setup({
      userDataDir: overrides.userDataDir as string,
      ...(overrides.devRoots === undefined ? {} : { devRoots: overrides.devRoots }),
    });
    expect(composition.settings.get().devRoots).toEqual([realpathSync(rootsOverride)]);
    expect(statSync(path.join(userDataOverride, DB_FILE_NAME)).isFile()).toBe(true);
  });
});
