import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ScannerEventSchema,
  ScannerRequestSchema,
  ScannerResponseSchema,
  type ScannerMessage,
  type ScannerRequest,
} from '@shared/contracts';
import { createMemoryPortPair, createRpcEndpoint, type RpcPort } from '@node/rpc/port-rpc';
import {
  createUtilityHost,
  type CrashInfo,
  type UtilityChildLike,
  type UtilityHostDeps,
} from '../utility-host';

interface FakeChild extends UtilityChildLike {
  killed: boolean;
  posted: { message: unknown; transfer: unknown[] | undefined }[];
  exit(code: number | null): void;
}

/**
 * A fake child process. `answer` decides whether the "child" end of the channel serves
 * requests (and so answers heartbeats) or stays silent.
 */
function makeDeps(options: { answer?: boolean | ((index: number) => boolean) } = {}) {
  const children: FakeChild[] = [];
  const childPorts: RpcPort[] = [];
  const answers = (index: number): boolean =>
    typeof options.answer === 'function' ? options.answer(index) : (options.answer ?? true);
  const forkError = { value: null as Error | null };

  const deps: UtilityHostDeps = {
    fork: () => {
      if (forkError.value) throw forkError.value;
      const exitListeners: ((code: number | null) => void)[] = [];
      const child: FakeChild = {
        killed: false,
        posted: [],
        postMessage(message, transfer) {
          this.posted.push({ message, transfer });
        },
        kill() {
          this.killed = true;
          return true;
        },
        onExit(listener) {
          exitListeners.push(listener);
        },
        exit(code) {
          for (const l of exitListeners) l(code);
        },
      };
      children.push(child);
      return child;
    },
    createChannel: () => {
      const pair = createMemoryPortPair();
      const index = children.length - 1;
      childPorts.push(pair[1]);
      if (answers(index)) {
        createRpcEndpoint<ScannerRequest, never, never, ScannerMessage>({
          port: pair[1],
          requestSchema: ScannerRequestSchema,
          handler: (req) => ({ type: 'pong', nonce: req.type === 'ping' ? req.nonce : '' }),
        });
      }
      return { port1: pair[0], port2: pair[1] };
    },
  };
  return { deps, children, childPorts, forkError };
}

function makeHost(deps: UtilityHostDeps, extra: { requestTimeoutMs?: number } = {}) {
  return createUtilityHost<
    Extract<ScannerMessage, { type: 'pong' | 'result' | 'error' }>,
    Extract<ScannerMessage, { type: 'ready' | 'progress' | 'partial' }>,
    unknown
  >({
    name: 'scanner',
    entryPath: '/fake/scanner.js',
    deps,
    responseSchema: ScannerResponseSchema,
    eventSchema: ScannerEventSchema,
    ...extra,
  });
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('UtilityHost', () => {
  it('forks the entry and transfers one end of the channel', () => {
    const { deps, children } = makeDeps();
    const host = makeHost(deps);
    host.start();
    expect(children).toHaveLength(1);
    expect(children[0]?.posted).toHaveLength(1);
    expect(children[0]?.posted[0]?.message).toEqual({ type: 'port' });
    expect(children[0]?.posted[0]?.transfer).toHaveLength(1);
    host.stop();
  });

  it('pings every 5 s and does not respawn a child that answers', async () => {
    const { deps, children, childPorts } = makeDeps();
    const host = makeHost(deps);
    const crashes: CrashInfo[] = [];
    host.onCrash((c) => crashes.push(c));
    const seen: unknown[] = [];
    host.start();
    childPorts[0]?.onMessage((d) => seen.push(d));
    await vi.advanceTimersByTimeAsync(4_999);
    expect(seen.filter((m) => (m as { k: string }).k === 'hb')).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(2);
    expect(seen.filter((m) => (m as { k: string }).k === 'hb')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(children).toHaveLength(1);
    expect(crashes).toEqual([]);
    expect(host.spawns).toBe(1);
    host.stop();
  });

  it('serves a request round trip while the child is healthy', async () => {
    const { deps } = makeDeps();
    const host = makeHost(deps);
    const answer = host.request({ type: 'ping', nonce: 'n1' });
    await vi.advanceTimersByTimeAsync(1);
    await expect(answer).resolves.toEqual({ type: 'pong', nonce: 'n1' });
    host.stop();
  });

  it('respawns a child that stops answering pings once, rejecting the pending request with TIMEOUT', async () => {
    const { deps, children } = makeDeps({ answer: false });
    const host = makeHost(deps);
    const crashes: CrashInfo[] = [];
    host.onCrash((c) => crashes.push(c));
    host.start();
    const pending = host.request({ type: 'ping', nonce: 'n1' }).catch((e: unknown) => e);

    await vi.advanceTimersByTimeAsync(14_999);
    expect(children).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(5_001); // the tick at 15 s sees 15 s of silence
    expect(await pending).toMatchObject({ code: 'TIMEOUT' });
    expect(children).toHaveLength(2);
    expect(children[0]?.killed).toBe(true);
    expect(children[1]?.killed).toBe(false);
    expect(crashes).toEqual([
      { name: 'scanner', reason: 'silent', exitCode: null, respawned: true },
    ]);

    await vi.advanceTimersByTimeAsync(9_000); // still inside the new child's 15 s
    expect(children).toHaveLength(2);
    expect(host.spawns).toBe(2);
    host.stop();
  });

  it('reports an exiting child through onCrash and restarts it on the next request', async () => {
    const { deps, children } = makeDeps();
    const host = makeHost(deps);
    const crashes: CrashInfo[] = [];
    host.onCrash((c) => crashes.push(c));
    host.start();
    const first = children[0] as FakeChild;
    // Make the first request hang by silencing the child end: close its port.
    const inFlight = host.request({ type: 'ping', nonce: 'a' }).catch((e: unknown) => e);
    first.exit(139);
    expect(await inFlight).toMatchObject({ code: 'INTERNAL' });
    expect(crashes).toEqual([{ name: 'scanner', reason: 'exit', exitCode: 139, respawned: false }]);
    expect(host.running).toBe(false);

    const next = host.request({ type: 'ping', nonce: 'b' });
    await vi.advanceTimersByTimeAsync(1);
    await expect(next).resolves.toEqual({ type: 'pong', nonce: 'b' });
    expect(children).toHaveLength(2);
    host.stop();
  });

  it('ignores the exit event of a child it already replaced', async () => {
    const { deps, children } = makeDeps({ answer: (i) => i > 0 });
    const host = makeHost(deps);
    const crashes: CrashInfo[] = [];
    host.onCrash((c) => crashes.push(c));
    host.start();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(children).toHaveLength(2);
    children[0]?.exit(0); // the killed first child reports its exit late
    expect(crashes.map((c) => c.reason)).toEqual(['silent']);
    expect(host.running).toBe(true);
    host.stop();
  });

  it('never throws into main: failing fork and throwing listeners are contained', async () => {
    const { deps, forkError } = makeDeps();
    forkError.value = new Error('fork failed');
    const host = makeHost(deps);
    host.onCrash(() => {
      throw new Error('listener bug');
    });
    expect(() => host.start()).not.toThrow();
    await expect(host.request({ type: 'ping', nonce: 'x' })).rejects.toMatchObject({
      code: 'INTERNAL',
    });
    host.stop();
  });

  it('delivers child events to listeners', async () => {
    const { deps, childPorts } = makeDeps();
    const host = makeHost(deps);
    const events: unknown[] = [];
    host.onEvent((e) => events.push(e));
    host.start();
    childPorts[0]?.postMessage({ k: 'evt', payload: { type: 'ready' } });
    childPorts[0]?.postMessage({ k: 'evt', payload: { type: 'bogus' } });
    await vi.advanceTimersByTimeAsync(1);
    expect(events).toEqual([{ type: 'ready' }]);
    host.stop();
  });

  it('stop kills the child and rejects in-flight requests with CANCELLED', async () => {
    const { deps, children } = makeDeps({ answer: false });
    const host = makeHost(deps);
    host.start();
    const pending = host.request({ type: 'ping', nonce: 'a' }).catch((e: unknown) => e);
    host.stop();
    expect(await pending).toMatchObject({ code: 'CANCELLED' });
    expect(children[0]?.killed).toBe(true);
    await expect(host.request({ type: 'ping', nonce: 'b' })).rejects.toMatchObject({
      code: 'CANCELLED',
    });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(children).toHaveLength(1);
  });
});
