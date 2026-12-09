// Headless scanner-fork test (CDU032a): builds the scanner utility entry, forks it as a plain Node
// child with an IPC channel (no Electron), and talks to it through the real UtilityHost and
// port-rpc. A real scan runs over a git fixture repo; afterwards no scratch dir may be left behind.
import { fork, type ChildProcess } from 'node:child_process';
import { mkdtemp, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { build } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ScannerEventSchema,
  ScannerResponseSchema,
  type ScannerEvent,
  type ScannerRequest,
  type ScannerResponse,
} from '@shared/contracts';
import { fromProcessIpc } from '@node/rpc/port-rpc';
import { GitFixture } from '../../../tests/fixtures/git-fixture';
import { createUtilityHost, type UtilityHost, type UtilityHostDeps } from '../utility/utility-host';

const ROOT = path.resolve(import.meta.dirname, '../../..');
const SCRATCH_PREFIX = 'cdu-mt-';

let buildDir = '';
let entryPath = '';
let childTmp = '';
let childHome = '';
let fx: GitFixture;
let worktreePath = '';
let host: UtilityHost<ScannerResponse, ScannerEvent, ScannerRequest> | null = null;
let child: ChildProcess | null = null;

/** Binds UtilityHost to child_process.fork: the host's channel is the child's IPC channel. */
function nodeForkDeps(): UtilityHostDeps {
  return {
    fork(entry) {
      const forked = fork(entry, [], {
        // The scanner's scratch dirs land under TMPDIR, so a private one makes leaks visible
        // without racing other tests that also create cdu-mt-* dirs. An empty HOME keeps repo
        // discovery away from the developer's real Claude project logs.
        env: { ...process.env, TMPDIR: childTmp, HOME: childHome },
        stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      });
      child = forked;
      return {
        postMessage: () => undefined, // the Electron port hand-off does not exist over Node IPC
        kill: () => forked.kill(),
        onExit: (listener) => void forked.on('exit', (code) => listener(code)),
      };
    },
    createChannel() {
      return { port1: fromProcessIpc(child as unknown as ChildProcess as never), port2: null };
    },
  };
}

beforeAll(async () => {
  buildDir = await realpath(await mkdtemp(path.join(tmpdir(), 'cdu-scanner-build-')));
  childTmp = await realpath(await mkdtemp(path.join(tmpdir(), 'cdu-scanner-tmp-')));
  childHome = await realpath(await mkdtemp(path.join(tmpdir(), 'cdu-scanner-home-')));
  await build({
    configFile: false,
    root: ROOT,
    logLevel: 'error',
    resolve: {
      alias: {
        '@shared': path.join(ROOT, 'src/shared'),
        '@lib': path.join(ROOT, 'src/lib'),
        '@node': path.join(ROOT, 'src/node'),
      },
    },
    ssr: { noExternal: true, target: 'node' },
    build: {
      ssr: path.join(ROOT, 'src/utility/scanner/index.ts'),
      outDir: buildDir,
      emptyOutDir: true,
      minify: false,
      rollupOptions: { output: { format: 'es', entryFileNames: 'scanner.mjs' } },
    },
  });
  entryPath = path.join(buildDir, 'scanner.mjs');

  fx = await GitFixture.create('cdu-scanner-fx-');
  const repo = await fx.repo('main-repo');
  await fx.bareOrigin(repo);
  worktreePath = fx.addWorktree(repo, 'wt-feature', 'feature');
  await fx.commit(worktreePath, 'feature work', { 'feature.txt': 'work\n' });
}, 60_000);

afterAll(async () => {
  host?.stop();
  await Promise.all(
    [buildDir, childTmp, childHome]
      .filter((dir) => dir !== '')
      .map((dir) => rm(dir, { recursive: true, force: true })),
  );
  await fx?.cleanup();
});

describe('scanner utility entry over Node process IPC', () => {
  it('answers ping, streams progress, returns a real scan and leaves no scratch dir', async () => {
    host = createUtilityHost<ScannerResponse, ScannerEvent, ScannerRequest>({
      name: 'scanner',
      entryPath,
      deps: nodeForkDeps(),
      responseSchema: ScannerResponseSchema,
      eventSchema: ScannerEventSchema,
    });
    const events: ScannerEvent[] = [];
    host.onEvent((event) => events.push(event));
    const crashes: unknown[] = [];
    host.onCrash((info) => crashes.push(info));

    const pong = await host.request({ type: 'ping', nonce: 'fork-test' }, { timeoutMs: 15_000 });
    expect(pong).toEqual({ type: 'pong', nonce: 'fork-test' });

    const response = await host.request(
      {
        type: 'scan',
        requestId: 'fork-scan-1',
        devRoots: [fx.root],
        addedPaths: [],
        staleDays: 14,
        gitPath: fx.gitPath,
        dockerPath: null,
      },
      { timeoutMs: 45_000 },
    );

    expect(response.type).toBe('result');
    if (response.type !== 'result') return;
    expect(response.requestId).toBe('fork-scan-1');
    expect(response.result.final).toBe(true);
    expect(response.result.error).toBeUndefined();
    const found = response.result.worktrees.find((w) => w.path === worktreePath);
    expect(found).toBeDefined();
    expect(found?.itemId).toBe(`wt:${worktreePath}`);
    expect(found?.branch).toBe('feature');
    expect(found?.sizeBytes).toBeGreaterThan(0);
    // main-repo (primary checkout) and wt-feature
    expect(response.result.worktrees.length).toBeGreaterThanOrEqual(2);
    expect(response.result.docker.state).toBe('not_installed');

    expect(events.some((e) => e.type === 'ready')).toBe(true);
    expect(events.filter((e) => e.type === 'progress').length).toBeGreaterThan(0);
    expect(events.every((e) => e.type === 'ready' || e.requestId === 'fork-scan-1')).toBe(true);
    expect(crashes).toEqual([]);

    const leftovers = (await readdir(childTmp)).filter((name) => name.startsWith(SCRATCH_PREFIX));
    expect(leftovers).toEqual([]);
  }, 90_000);
});
