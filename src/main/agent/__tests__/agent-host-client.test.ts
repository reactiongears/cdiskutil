import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AgentHostRequestSchema,
  ScannerEventSchema,
  ScannerRequestSchema,
  ScannerResponseSchema,
  type AgentHostMessage,
  type AgentHostRequest,
  type DockerItem,
  type ScannerMessage,
  type ScannerRequest,
  type WorktreeItem,
} from '@shared/contracts';
import { createMemoryPortPair, createRpcEndpoint, type RpcPort } from '@node/rpc/port-rpc';
import type { ToolStatus } from '@node/tool-locator';
import {
  createUtilityHost,
  type UtilityChildLike,
  type UtilityHostDeps,
} from '../../utility/utility-host';
import {
  AGENT_EMPTY_CWD_NAME,
  createAgentHostClient,
  createAgentUtilityHost,
  prepareEmptyCwd,
} from '../agent-host-client';

interface FakeChild extends UtilityChildLike {
  exit(code: number | null): void;
}

type ChildHandler = (
  req: AgentHostRequest,
  index: number,
) => AgentHostMessage | Promise<AgentHostMessage>;

/** Fake utility process whose "child" end answers agent-host requests with `handler`. */
function makeAgentDeps(handler: ChildHandler) {
  const children: FakeChild[] = [];
  const seen: AgentHostRequest[] = [];
  const deps: UtilityHostDeps = {
    fork: () => {
      const listeners: ((code: number | null) => void)[] = [];
      const child: FakeChild = {
        postMessage: () => undefined,
        kill: () => true,
        onExit: (l) => listeners.push(l),
        exit: (code) => listeners.forEach((l) => l(code)),
      };
      children.push(child);
      return child;
    },
    createChannel: () => {
      const [host, childPort] = createMemoryPortPair();
      const index = children.length - 1;
      createRpcEndpoint<AgentHostRequest, never, never, AgentHostMessage>({
        port: childPort,
        requestSchema: AgentHostRequestSchema,
        handler: (req) => {
          if (req.type === 'ping') return { type: 'pong', nonce: req.nonce };
          seen.push(req);
          return handler(req, index);
        },
      });
      return { port1: host, port2: childPort as RpcPort };
    },
  };
  return { deps, children, seen };
}

const SAFETY: WorktreeItem['safety'] = {
  removable: false,
  needsOverride: false,
  needsTypedConfirm: false,
  verdict: 'Keep',
  tile: 'unknown',
  reasons: [],
};

const worktree: WorktreeItem = {
  itemId: 'wt:/r/a',
  path: '/r/a',
  repo: 'repo',
  branch: 'main',
  headSha: 'a'.repeat(40),
  flags: {
    primary: false,
    merged: false,
    dirty: false,
    unpushed: 0,
    detached: false,
    locked: false,
    prunable: false,
    missing: false,
    stale: false,
  },
  dirtyFileCount: 0,
  operationInProgress: null,
  lastTouched: 1,
  lastTouchedSource: 'head_commit',
  sizeBytes: 1,
  breakdown: [],
  buildDirs: [],
  safety: SAFETY,
  ahead: null,
  behind: null,
};

const docker: DockerItem = {
  itemId: 'dk:volume:v',
  dockerKind: 'volume',
  dockerId: 'v',
  name: 'v',
  sizeBytes: 1,
  inUse: false,
  createdAt: '2026-01-01T00:00:00Z',
  meta: {},
  safety: SAFETY,
};

const found = (p: string): ToolStatus => ({
  found: true,
  path: p,
  version: '2.2.0',
  compatible: true,
});
const missing: ToolStatus = { found: false, path: null, version: null, compatible: false };

function locator(claude: ToolStatus = found('/opt/homebrew/bin/claude')) {
  return {
    locateAll: () =>
      Promise.resolve({ git: found('/opt/homebrew/bin/git'), docker: missing, claude }),
    agentPath: () => '/opt/homebrew/bin:/usr/bin:/bin',
  };
}

let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cdu-agent-client-'));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

const okHandler: ChildHandler = (req) => {
  switch (req.type) {
    case 'configure':
      return { type: 'configured', requestId: req.requestId };
    case 'auth_status':
      return { type: 'auth_result', requestId: req.requestId, state: 'signed_in' };
    case 'summary_worktree':
    case 'summary_docker':
      return {
        type: 'summary',
        requestId: req.requestId,
        summary: { oneLine: 'one', full: 'full' },
      };
    default:
      return { type: 'error', requestId: 'x', error: { code: 'VALIDATION_FAILED', message: 'no' } };
  }
};

function makeClient(handler: ChildHandler, claude?: ToolStatus) {
  const fake = makeAgentDeps(handler);
  const host = createAgentUtilityHost({ deps: fake.deps, entryPath: '/fake/agent.js' });
  const client = createAgentHostClient({
    host,
    locator: locator(claude),
    userData: tmp,
    home: '/Users/test',
  });
  return { ...fake, host, client };
}

describe('prepareEmptyCwd', () => {
  it('creates a 0700 directory', async () => {
    const dir = path.join(tmp, AGENT_EMPTY_CWD_NAME);
    expect(await prepareEmptyCwd(tmp)).toBe(dir);
    expect(fs.readdirSync(dir)).toEqual([]);
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
  });

  it('renames a non-empty directory aside instead of deleting anything', async () => {
    const dir = path.join(tmp, AGENT_EMPTY_CWD_NAME);
    fs.mkdirSync(dir, { mode: 0o755 });
    fs.writeFileSync(path.join(dir, 'stray.txt'), 'x');
    fs.mkdirSync(path.join(dir, 'nested'));
    expect(await prepareEmptyCwd(tmp, undefined, () => 1234)).toBe(dir);
    expect(fs.readdirSync(dir)).toEqual([]);
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    const stale = `${dir}.stale-1234`;
    expect(fs.readFileSync(path.join(stale, 'stray.txt'), 'utf8')).toBe('x');
    expect(fs.existsSync(path.join(stale, 'nested'))).toBe(true);
  });

  it('refuses a symlink in place of the directory', async () => {
    const target = path.join(tmp, 'elsewhere');
    fs.mkdirSync(target);
    fs.symlinkSync(target, path.join(tmp, AGENT_EMPTY_CWD_NAME));
    await expect(prepareEmptyCwd(tmp)).rejects.toMatchObject({ code: 'AGENT_UNAVAILABLE' });
  });
});

describe('AgentHostClient', () => {
  it('forks lazily and configures exactly once before the first request', async () => {
    const { client, children, seen } = makeClient(okHandler);
    expect(children).toHaveLength(0);
    expect(await client.authStatus()).toBe('signed_in');
    await client.summarizeWorktree(worktree);
    await client.summarizeDocker(docker);
    expect(children).toHaveLength(1);
    expect(seen.map((r) => r.type)).toEqual([
      'configure',
      'auth_status',
      'summary_worktree',
      'summary_docker',
    ]);
    const cfg = seen[0];
    expect(cfg?.type === 'configure' && cfg.config).toEqual({
      claudePath: '/opt/homebrew/bin/claude',
      agentPath: '/opt/homebrew/bin:/usr/bin:/bin',
      home: '/Users/test',
      emptyCwd: path.join(tmp, AGENT_EMPTY_CWD_NAME),
      gitPath: '/opt/homebrew/bin/git',
    });
    expect(fs.statSync(path.join(tmp, AGENT_EMPTY_CWD_NAME)).mode & 0o777).toBe(0o700);
    client.stop();
  });

  it('fails with TOOL_MISSING and does not fork when claude is not found', async () => {
    const { client, children } = makeClient(okHandler, missing);
    await expect(client.authStatus()).rejects.toMatchObject({ code: 'TOOL_MISSING' });
    expect(children).toHaveLength(0);
    client.stop();
  });

  it('fails with TOOL_MISSING and does not fork when claude is below the required version', async () => {
    const tooOld: ToolStatus = {
      ...found('/opt/homebrew/bin/claude'),
      version: '2.1.310',
      compatible: false,
    };
    const { client, children } = makeClient(okHandler, tooOld);
    await expect(client.authStatus()).rejects.toMatchObject({
      code: 'TOOL_MISSING',
      message: expect.stringContaining('too old'),
    });
    expect(children).toHaveLength(0);
    client.stop();
  });

  it('runs with a claude between the required and recommended versions', async () => {
    const atFloor: ToolStatus = {
      ...found('/opt/homebrew/bin/claude'),
      version: '2.1.311',
      compatible: true,
      requiredVersion: '2.1.311',
      recommendedVersion: '2.1.337',
    };
    const { client, children } = makeClient(okHandler, atFloor);
    await client.authStatus();
    expect(children).toHaveLength(1);
    client.stop();
  });

  it('turns an agent error message into a thrown taxonomy error', async () => {
    const { client } = makeClient((req) =>
      req.type === 'configure'
        ? { type: 'configured', requestId: req.requestId }
        : {
            type: 'error',
            requestId: 'r',
            error: { code: 'AUTH_REQUIRED', message: 'sign in' },
          },
    );
    await expect(client.summarizeWorktree(worktree)).rejects.toMatchObject({
      code: 'AUTH_REQUIRED',
    });
    client.stop();
  });

  it('fails in-flight calls with AGENT_UNAVAILABLE on a crash, leaves other hosts alone, and recovers', async () => {
    let hang = true;
    const { client, children, seen } = makeClient((req, index) => {
      if (req.type === 'summary_worktree' && hang && index === 0)
        return new Promise(() => undefined);
      return okHandler(req, index);
    });

    // A second utility host (stands in for the scanner) that must be unaffected.
    const scanner = createUtilityHost<
      Extract<ScannerMessage, { type: 'pong' | 'result' | 'error' }>,
      Extract<ScannerMessage, { type: 'ready' | 'progress' | 'partial' }>,
      ScannerRequest
    >({
      name: 'scanner',
      entryPath: '/fake/scanner.js',
      deps: {
        fork: () => ({ postMessage: () => undefined, kill: () => true, onExit: () => undefined }),
        createChannel: () => {
          const [a, b] = createMemoryPortPair();
          createRpcEndpoint<ScannerRequest, never, never, ScannerMessage>({
            port: b,
            requestSchema: ScannerRequestSchema,
            handler: (req) => ({ type: 'pong', nonce: req.type === 'ping' ? req.nonce : '' }),
          });
          return { port1: a, port2: b };
        },
      },
      responseSchema: ScannerResponseSchema,
      eventSchema: ScannerEventSchema,
    });

    const inFlight = client.summarizeWorktree(worktree);
    const settled = inFlight.then(
      () => 'resolved',
      (e: unknown) => (e as { code?: string }).code,
    );
    await new Promise((r) => setTimeout(r, 20));
    children[0]?.exit(1);
    expect(await settled).toBe('AGENT_UNAVAILABLE');

    // The scan side keeps answering.
    await expect(scanner.request({ type: 'ping', nonce: 'n1' })).resolves.toMatchObject({
      type: 'pong',
      nonce: 'n1',
    });

    // The next call restarts the agent and configures the new child again.
    hang = false;
    await expect(client.summarizeWorktree(worktree)).resolves.toEqual({
      oneLine: 'one',
      full: 'full',
    });
    expect(children).toHaveLength(2);
    expect(seen.filter((r) => r.type === 'configure')).toHaveLength(2);
    scanner.stop();
    client.stop();
  });
});
