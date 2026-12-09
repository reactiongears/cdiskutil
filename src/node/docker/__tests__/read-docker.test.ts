import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { DOCKER_ID_RE } from '@shared/contracts';
import { buildDockerReadArgv } from '../../exec/command-policy';
import type { CommandResult, RunReadOptions } from '../../exec/run-command';
import { readDocker, type RunReadFn } from '../read-docker';

const FIXTURES = resolve(import.meta.dirname, '../../../../tests/fixtures/docker');
const text = (name: string): string => readFileSync(resolve(FIXTURES, name), 'utf8');
const L = JSON.parse(text('cli-lists.json')) as Record<string, string>;

const DOCKER = '/usr/local/bin/docker';
const ok = (stdout: string): CommandResult => ({
  exitCode: 0,
  stdout,
  stderr: '',
  timedOut: false,
});
const fail = (): CommandResult => ({
  exitCode: 1,
  stdout: '',
  stderr: 'Cannot connect to the Docker daemon',
  timedOut: false,
});
const timeout = (): CommandResult => ({ exitCode: null, stdout: '', stderr: '', timedOut: true });

type Handler = (argv: string[]) => CommandResult | Error;

interface Call {
  argv: string[];
  opts: RunReadOptions;
}

/** Route key for an argv with the leading --context pair removed. */
function routeOf(argv: string[]): string {
  const rest = argv[0] === '--context' ? argv.slice(2) : argv;
  if (rest[0] === 'inspect') return `inspect ${rest[2]}`;
  if (rest[0] === 'system') return rest.includes('-v') ? 'system df -v' : 'system df';
  if (rest[0] === 'context' || rest[0] === 'volume' || rest[0] === 'image') {
    return `${rest[0]} ${rest[1]}`;
  }
  return rest[0] ?? '';
}

function happyHandlers(): Record<string, Handler> {
  return {
    'context inspect': () => ok(L.contextInspect ?? ''),
    version: () => ok('29.3.1\n'),
    info: () => ok(L.daemonId ?? ''),
    'system df -v': () => ok(text('df-v.json')),
    'system df': () => ok(L.systemDf ?? ''),
    ps: () => ok(L.ps ?? ''),
    'volume ls': () => ok(L.volumes ?? ''),
    'image ls': () => ok(L.images ?? ''),
    'inspect container': () => ok(L.containerInspect ?? ''),
    'inspect volume': () => ok(L.volumeInspect ?? ''),
  };
}

function makeRun(handlers: Record<string, Handler>): { run: RunReadFn; calls: Call[] } {
  const calls: Call[] = [];
  const run: RunReadFn = async (tool, argv, opts) => {
    expect(tool).toBe('docker');
    // Every argv must also pass the real read policy, exactly as runRead would enforce it.
    buildDockerReadArgv(argv, opts.pinnedContext);
    calls.push({ argv: [...argv], opts });
    const handler = handlers[routeOf([...argv])];
    if (handler === undefined) throw new Error(`unhandled docker call: ${argv.join(' ')}`);
    const out = handler([...argv]);
    if (out instanceof Error) throw out;
    return out;
  };
  return { run, calls };
}

let dir: string;
let rawPath: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'cdu-docker-'));
  rawPath = join(dir, 'Docker.raw');
  writeFileSync(rawPath, Buffer.alloc(64 * 1024, 1));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));
afterEach(() => vi.restoreAllMocks());

describe('readDocker: pinned context and state', () => {
  it('pins the context, then passes --context <name> on every later call', async () => {
    const { run, calls } = makeRun(happyHandlers());
    const result = await readDocker({ binaryPath: DOCKER, run, vmDiskPath: rawPath });

    expect(result.info).toMatchObject({
      state: 'ok',
      contextName: 'desktop-linux',
      daemonId: 'f0a09576-3004-43eb-a7b8-39d20b946348',
    });
    expect(calls[0]?.argv).toEqual(['context', 'inspect']);
    expect(calls[0]?.opts.pinnedContext).toBeUndefined();
    const later = calls.slice(1);
    expect(later.length).toBeGreaterThan(5);
    for (const call of later) {
      expect(call.argv.slice(0, 2)).toEqual(['--context', 'desktop-linux']);
      expect(call.opts.pinnedContext).toBe('desktop-linux');
      expect(call.opts.binaryPath).toBe(DOCKER);
    }
  });

  it('reports the Docker.raw allocated size from st_blocks, and null when absent', async () => {
    const { run } = makeRun(happyHandlers());
    const present = await readDocker({ binaryPath: DOCKER, run, vmDiskPath: rawPath });
    expect(present.info.vmDiskBytes).toBe(statSync(rawPath).blocks * 512);
    expect(present.info.vmDiskBytes).toBeGreaterThan(0);

    const absent = await readDocker({ binaryPath: DOCKER, run, vmDiskPath: join(dir, 'nope.raw') });
    expect(absent.info.vmDiskBytes).toBeNull();
  });

  it.each([
    ['tcp', 'contextInspectTcp', 'remote'],
    ['ssh', 'contextInspectSsh', 'sshbox'],
  ])('gives unsupported_context for a %s endpoint and runs nothing else', async (_n, key, name) => {
    const handlers = happyHandlers();
    handlers['context inspect'] = () => ok(L[key] ?? '');
    const { run, calls } = makeRun(handlers);
    const result = await readDocker({ binaryPath: DOCKER, run, vmDiskPath: rawPath });
    expect(result.info).toEqual({
      state: 'unsupported_context',
      contextName: name,
      daemonId: null,
      vmDiskBytes: null,
    });
    expect(result.items).toEqual([]);
    expect(calls).toHaveLength(1);
  });

  it('treats a context name that could be read as a flag as unsupported', async () => {
    const handlers = happyHandlers();
    handlers['context inspect'] = () =>
      ok(JSON.stringify([{ Name: '--host=x', Endpoints: { docker: { Host: 'unix:///x' } } }]));
    const { run, calls } = makeRun(handlers);
    const result = await readDocker({ binaryPath: DOCKER, run });
    expect(result.info.state).toBe('unsupported_context');
    expect(result.info.contextName).toBeNull();
    expect(calls).toHaveLength(1);
  });

  it('gives not_installed without calling anything when there is no binary', async () => {
    const { run, calls } = makeRun(happyHandlers());
    const result = await readDocker({ binaryPath: null, run });
    expect(result.info.state).toBe('not_installed');
    expect(result.items).toEqual([]);
    expect(calls).toHaveLength(0);
  });

  it('gives not_installed when spawning fails with ENOENT, without throwing', async () => {
    const handlers = happyHandlers();
    handlers['context inspect'] = () => new Error('could not run docker (ENOENT)');
    const { run } = makeRun(handlers);
    await expect(readDocker({ binaryPath: DOCKER, run })).resolves.toMatchObject({
      info: { state: 'not_installed' },
    });
  });

  it('gives not_running when the daemon errors, without throwing', async () => {
    const handlers = happyHandlers();
    handlers.version = () => fail();
    const { run, calls } = makeRun(handlers);
    const result = await readDocker({ binaryPath: DOCKER, run, vmDiskPath: rawPath });
    expect(result.info).toMatchObject({ state: 'not_running', contextName: 'desktop-linux' });
    expect(result.items).toEqual([]);
    // Nothing past the liveness check ran.
    expect(calls.map((c) => routeOf(c.argv))).toEqual(['context inspect', 'version']);
  });

  it('gives timed_out when version times out', async () => {
    const handlers = happyHandlers();
    handlers.version = () => timeout();
    const { run } = makeRun(handlers);
    const result = await readDocker({ binaryPath: DOCKER, run });
    expect(result.info.state).toBe('timed_out');
    expect(result.items).toEqual([]);
  });

  it('gives timed_out when every data call times out', async () => {
    const handlers = happyHandlers();
    for (const key of ['system df -v', 'ps', 'volume ls', 'image ls'])
      handlers[key] = () => timeout();
    const { run } = makeRun(handlers);
    const result = await readDocker({ binaryPath: DOCKER, run });
    expect(result.info.state).toBe('timed_out');
  });

  it('keeps the state ok with a null daemonId when docker info fails', async () => {
    const handlers = happyHandlers();
    handlers.info = () => fail();
    const { run } = makeRun(handlers);
    const result = await readDocker({ binaryPath: DOCKER, run });
    expect(result.info).toMatchObject({ state: 'ok', daemonId: null });
    expect(result.items.length).toBeGreaterThan(0);
  });

  it('rethrows an abort instead of reporting a state', async () => {
    const controller = new AbortController();
    const run: RunReadFn = () => {
      controller.abort();
      return Promise.reject(new Error('aborted'));
    };
    await expect(
      readDocker({ binaryPath: DOCKER, run, signal: controller.signal }),
    ).rejects.toThrow('aborted');
  });
});

describe('readDocker: items', () => {
  it('returns items with ids matching the id rules and actions with reclaimable sizes', async () => {
    const { run } = makeRun(happyHandlers());
    const { items, dfFailed } = await readDocker({ binaryPath: DOCKER, run, vmDiskPath: rawPath });
    expect(dfFailed).toBe(false);
    expect(items.filter((i) => i.dockerKind === 'image')).toHaveLength(6);
    expect(items.filter((i) => i.dockerKind === 'container')).toHaveLength(4);
    expect(items.filter((i) => i.dockerKind === 'volume')).toHaveLength(6); // -bad-name dropped
    for (const item of items) {
      if (item.dockerKind === 'image' || item.dockerKind === 'container') {
        expect(item.dockerId).toMatch(DOCKER_ID_RE);
      }
    }
    const action = items.find((i) => i.itemId === 'dk:action:builder-prune');
    expect(action?.sizeBytes).toBe(2_500_000_000);
    // Volume createdAt comes from the inspect batch.
    expect(items.find((i) => i.dockerId === 'pgdata')?.createdAt).toBe('2026-05-28T09:20:32Z');
  });

  it('still returns the lists with null sizes when df -v fails', async () => {
    const handlers = happyHandlers();
    handlers['system df -v'] = () => fail();
    const { run } = makeRun(handlers);
    const result = await readDocker({ binaryPath: DOCKER, run, vmDiskPath: rawPath });
    expect(result.info.state).toBe('ok');
    expect(result.dfFailed).toBe(true);
    const volumes = result.items.filter((i) => i.dockerKind === 'volume');
    expect(volumes).toHaveLength(6);
    expect(volumes.every((v) => v.sizeBytes === null)).toBe(true);
    expect(result.items.filter((i) => i.dockerKind === 'image')).toHaveLength(6);
    // In-use still resolves from inspect, not from df.
    expect(result.items.find((i) => i.dockerId === 'cachevol')?.inUse).toBe(true);
    expect(result.items.find((i) => i.dockerId === 'orphan_vol')?.inUse).toBe(false);
  });

  it('copes with a df -v that returns garbage like a failure', async () => {
    const handlers = happyHandlers();
    handlers['system df -v'] = () => ok('<html>not json</html>');
    const { run } = makeRun(handlers);
    const result = await readDocker({ binaryPath: DOCKER, run, vmDiskPath: rawPath });
    expect(result.dfFailed).toBe(true);
    expect(result.items.length).toBeGreaterThan(0);
  });

  it("yields inUse 'unknown' (never removable) when inspect fails", async () => {
    const handlers = happyHandlers();
    handlers['inspect container'] = () => fail();
    handlers['system df -v'] = () => fail();
    const { run } = makeRun(handlers);
    const result = await readDocker({ binaryPath: DOCKER, run, vmDiskPath: rawPath });
    const orphan = result.items.find((i) => i.dockerId === 'orphan_vol');
    expect(orphan?.inUse).toBe('unknown');
    expect(orphan?.safety.removable).toBe(false);
    const alpine = result.items.find((i) => i.dockerKind === 'image' && i.name === 'alpine:latest');
    expect(alpine?.inUse).toBe('unknown');
    expect(alpine?.safety.removable).toBe(false);
  });

  it('batches inspect calls in chunks and stays on the pinned context', async () => {
    const { run, calls } = makeRun(happyHandlers());
    await readDocker({ binaryPath: DOCKER, run, vmDiskPath: rawPath, inspectChunkSize: 2 });
    const containerCalls = calls.filter((c) => routeOf(c.argv) === 'inspect container');
    const volumeCalls = calls.filter((c) => routeOf(c.argv) === 'inspect volume');
    expect(containerCalls).toHaveLength(2); // 4 containers / 2
    expect(volumeCalls).toHaveLength(3); // 6 valid volume names / 2
    for (const call of [...containerCalls, ...volumeCalls]) {
      expect(call.argv).toContain('--');
      expect(call.argv.slice(0, 2)).toEqual(['--context', 'desktop-linux']);
    }
  });

  it('never logs raw CLI output', async () => {
    const sink: string[] = [];
    const record = (...args: unknown[]): void => {
      sink.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
    };
    for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(console, method).mockImplementation(record);
    }
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
      record(String(chunk));
      return true;
    });
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
      record(String(chunk));
      return true;
    });
    const events: string[] = [];
    const log = (event: string, detail?: Record<string, unknown>): void => {
      events.push(`${event} ${JSON.stringify(detail ?? {})}`);
    };

    const handlers = happyHandlers();
    handlers['system df -v'] = () => fail();
    const { run } = makeRun(handlers);
    await readDocker({ binaryPath: DOCKER, run, vmDiskPath: rawPath, log });

    const everything = [...sink, ...events].join('\n');
    expect(events.length).toBeGreaterThan(0);
    for (const secret of [
      'hunter2',
      'POSTGRES_PASSWORD',
      'secret-project',
      '/var/lib/docker',
      'Cannot connect',
    ]) {
      expect(everything).not.toContain(secret);
    }
  });
});
