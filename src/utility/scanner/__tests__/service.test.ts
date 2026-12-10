import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ScannerEventSchema,
  ScannerResponseSchema,
  type ScanRequest,
  type ScannerEvent,
  type ScannerMessage,
  type ScannerRequest,
} from '@shared/contracts';
import { sweepScratchDirs } from '@node/fs/scratch-dir';
import { createMemoryPortPair, createRpcEndpoint } from '@node/rpc/port-rpc';
import type { PipelineDeps } from '../pipeline';
import { startScannerService } from '../service';

const REQUEST: ScanRequest = {
  type: 'scan',
  requestId: 'scan-1',
  devRoots: [],
  addedPaths: [],
  staleDays: 14,
  gitPath: '/usr/bin/git',
  dockerPath: null,
};

function makeDeps(overrides: Partial<PipelineDeps> = {}): PipelineDeps {
  return {
    discoverRepos: async () => ({ repos: [], deniedPaths: [], aborted: false }),
    readRepoWorktrees: async () => {
      throw new Error('unused');
    },
    sizeWalk: async () => {
      throw new Error('unused');
    },
    listWorkspacePackageRoots: async () => [],
    readDocker: async () => ({
      info: { state: 'not_installed', contextName: null, daemonId: null, vmDiskBytes: null },
      items: [],
      lastUsed: {},
      dfFailed: false,
    }),
    createScratchDir: async () => '/tmp/cdu-mt-svc',
    removeScratchDir: async () => undefined,
    now: () => 1_800_000_000_000,
    ...overrides,
  };
}

function connect(deps: PipelineDeps, sweep: () => Promise<unknown> = async () => 0) {
  const [mainPort, childPort] = createMemoryPortPair();
  const service = startScannerService({ port: childPort, deps, sweep });
  const events: ScannerEvent[] = [];
  const main = createRpcEndpoint<
    never,
    Extract<ScannerMessage, { type: 'pong' | 'result' | 'error' }>,
    ScannerEvent,
    ScannerRequest
  >({
    port: mainPort,
    responseSchema: ScannerResponseSchema,
    eventSchema: ScannerEventSchema,
    onEvent: (e) => events.push(e),
  });
  return { service, main, events };
}

const tempRoots: string[] = [];
const savedTmp = process.env['TMPDIR'];
afterEach(async () => {
  if (savedTmp === undefined) delete process.env['TMPDIR'];
  else process.env['TMPDIR'] = savedTmp;
  for (const dir of tempRoots.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe('scanner service', () => {
  it('announces ready after the startup sweep and answers ping with pong', async () => {
    const order: string[] = [];
    const sweep = vi.fn(async () => {
      order.push('sweep');
    });
    const { service, main, events } = connect(makeDeps(), sweep);
    await service.ready;
    order.push('ready');
    await expect(main.request({ type: 'ping', nonce: 'n-1' })).resolves.toEqual({
      type: 'pong',
      nonce: 'n-1',
    });
    expect(order).toEqual(['sweep', 'ready']);
    expect(events).toEqual([{ type: 'ready' }]);
    service.dispose();
  });

  it('still starts when the sweep fails, logging one generic warning without the error text', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const { service, events } = connect(makeDeps(), async () => {
        throw new Error('tmp unreadable /secret/path');
      });
      await service.ready;
      expect(events).toEqual([{ type: 'ready' }]);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).not.toContain('/secret/path');
      expect(warn.mock.calls[0]).toHaveLength(1);
      service.dispose();
    } finally {
      warn.mockRestore();
    }
  });

  it('sweeps leftover cdu-mt-* dirs at startup and leaves other dirs alone', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'cdu-service-test-'));
    tempRoots.push(root);
    process.env['TMPDIR'] = root;
    await mkdir(path.join(root, 'cdu-mt-leftover1'));
    await mkdir(path.join(root, 'cdu-mt-leftover2'));
    await mkdir(path.join(root, 'unrelated'));
    const { service } = connect(makeDeps(), () => sweepScratchDirs());
    await service.ready;
    expect((await readdir(root)).sort()).toEqual(['unrelated']);
    service.dispose();
  });

  it('runs a scan, streaming progress, and returns the final result', async () => {
    const { service, main, events } = connect(makeDeps());
    await service.ready;
    const response = await main.request(REQUEST);
    expect(response.type).toBe('result');
    if (response.type !== 'result') return;
    expect(response.requestId).toBe('scan-1');
    expect(response.result.final).toBe(true);
    const phases = events
      .flatMap((e) => (e.type === 'progress' ? [e.progress.phase] : []))
      // The git and size phases each end with a closing done/total event of their own phase.
      .filter((phase, i, all) => all[i - 1] !== phase);
    expect(phases).toEqual(['discover', 'git', 'size', 'docker']);
    service.dispose();
  });

  it('cancelling the request cancels the scan and rejects the caller with CANCELLED', async () => {
    let sawAbort = false;
    const deps = makeDeps({
      discoverRepos: (opts) =>
        new Promise((resolve) => {
          opts.signal?.addEventListener('abort', () => {
            sawAbort = true;
            resolve({ repos: [], deniedPaths: [], aborted: true });
          });
        }),
    });
    const { service, main } = connect(deps);
    await service.ready;
    const controller = new AbortController();
    const outcome = main.request(REQUEST, { signal: controller.signal }).catch((e: unknown) => e);
    await new Promise((r) => setTimeout(r, 5));
    controller.abort();
    expect(await outcome).toMatchObject({ code: 'CANCELLED' });
    await new Promise((r) => setTimeout(r, 5));
    expect(sawAbort).toBe(true);
    service.dispose();
  });

  it('the cancel request aborts the running scan by requestId', async () => {
    const deps = makeDeps({
      discoverRepos: (opts) =>
        new Promise((resolve) => {
          opts.signal?.addEventListener('abort', () =>
            resolve({ repos: [], deniedPaths: [], aborted: true }),
          );
        }),
    });
    const { service, main } = connect(deps);
    await service.ready;
    const scan = main.request(REQUEST).catch((e: unknown) => e);
    await new Promise((r) => setTimeout(r, 5));
    const ack = await main.request({ type: 'cancel', requestId: 'scan-1' });
    expect(ack).toMatchObject({ type: 'error', error: { code: 'CANCELLED' } });
    expect(await scan).toMatchObject({ code: 'CANCELLED' });
    service.dispose();
  });

  it('refuses a second concurrent scan with BUSY', async () => {
    const deps = makeDeps({ discoverRepos: () => new Promise(() => undefined) });
    const { service, main } = connect(deps);
    await service.ready;
    void main.request(REQUEST).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 5));
    await expect(main.request({ ...REQUEST, requestId: 'scan-2' })).rejects.toMatchObject({
      code: 'BUSY',
    });
    service.dispose();
  });
});
