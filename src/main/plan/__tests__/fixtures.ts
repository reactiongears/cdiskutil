// Shared fixtures for the plan tests: registry entries, a fake scan service and a plan registry
// wired to fakes (no git, no docker, no fs).
import { vi } from 'vitest';
import {
  makeDockerId,
  makeWorktreeId,
  type DockerItem,
  type DockerItemKind,
  type ReasonCode,
  type SafetyEvaluation,
  type ScanResult,
  type WorktreeFlags,
  type WorktreeItem,
} from '@shared/contracts';
import type { Reclaimable } from '@lib/docker/parse-docker';
import type { BuildDirCandidate } from '@node/fs/build-dir-candidates';
import type { OperationKind } from '../../operation-lock';
import {
  ScanRegistry,
  type RegisteredDocker,
  type RegisteredItem,
  type RegisteredWorktree,
} from '../../scan/scan-registry';
import type { ScanCurrent } from '../../scan/scan-service';
import { createPlanRegistry, type PlanRegistry } from '../plan-registry';

export const COMMON_DIR = '/Users/u/dev/repo/.git';
export const CTX = 'desktop-linux';
export const HEAD = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';

const NEUTRAL: SafetyEvaluation = {
  removable: false,
  needsOverride: false,
  needsTypedConfirm: false,
  verdict: 'Keep',
  tile: 'unknown',
  reasons: [],
};

export interface WorktreeOpts {
  flags?: Partial<WorktreeFlags>;
  branch?: string | null;
  dirtyFileCount?: number;
  operationInProgress?: WorktreeItem['operationInProgress'];
  commonDir?: string;
  buildDirs?: WorktreeItem['buildDirs'];
  /** Scan-time reasons (only volume_unmounted is read back by the plan). */
  scanReasons?: ReasonCode[];
}

export function worktreeEntry(name: string, opts: WorktreeOpts = {}): RegisteredWorktree {
  const realpath = `/Users/u/dev/repo-wt/${name}`;
  const item: WorktreeItem = {
    itemId: makeWorktreeId(realpath),
    path: realpath,
    repo: 'repo',
    branch: opts.branch === undefined ? `feat/${name}` : opts.branch,
    headSha: HEAD,
    flags: {
      primary: false,
      merged: true,
      dirty: false,
      unpushed: 0,
      detached: false,
      locked: false,
      prunable: false,
      missing: false,
      stale: false,
      ...opts.flags,
    },
    dirtyFileCount: opts.dirtyFileCount ?? 0,
    operationInProgress: opts.operationInProgress ?? null,
    lastTouched: 1,
    lastTouchedSource: 'head_commit',
    sizeBytes: 10_000,
    breakdown: [],
    buildDirs: opts.buildDirs ?? [],
    safety: { ...NEUTRAL, reasons: opts.scanReasons ?? [] },
    ahead: null,
    behind: null,
  };
  return {
    kind: 'worktree',
    itemId: item.itemId,
    realpath,
    repoCommonDir: opts.commonDir ?? COMMON_DIR,
    fingerprint: `fp:${name}`,
    item,
  };
}

export function dockerEntry(
  dockerKind: DockerItemKind,
  dockerId: string,
  opts: { name?: string; inUse?: boolean | 'unknown'; database?: boolean; sizeBytes?: number } = {},
): RegisteredDocker {
  const item: DockerItem = {
    itemId: makeDockerId(dockerKind, dockerId),
    dockerKind,
    dockerId,
    name: opts.name ?? dockerId,
    sizeBytes: opts.sizeBytes ?? 1234,
    inUse: opts.inUse ?? false,
    createdAt: '2026-01-01T00:00:00Z',
    meta: {},
    safety: { ...NEUTRAL, reasons: opts.database ? ['database_volume'] : [] },
  };
  return {
    kind: 'docker',
    itemId: item.itemId,
    dockerKind,
    dockerId,
    fingerprint: `${dockerId}:${item.createdAt}`,
    item,
  };
}

export const IMAGE_ID = 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789';
export const CONTAINER_ID = '0123456789abcdef0123';

export class FakeScan {
  scanning = false;
  docker: ScanResult['docker'] = {
    state: 'ok',
    contextName: CTX,
    daemonId: 'daemon-1',
    vmDiskBytes: null,
  };
  private readonly listeners = new Set<(result: ScanResult) => void>();

  isScanning = (): boolean => this.scanning;

  onScanCompleted = (listener: (result: ScanResult) => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  current = (): ScanCurrent => ({
    running: this.scanning,
    progress: null,
    result: this.result(),
  });

  /** Fires the scan-completed listeners, as ScanService does after a finished scan. */
  complete(): void {
    const result = this.result();
    for (const listener of [...this.listeners]) listener(result);
  }

  private result(): ScanResult {
    return {
      final: true,
      scannedAt: 0,
      worktrees: [],
      dockerItems: [],
      docker: this.docker,
      deniedPaths: [],
    };
  }
}

export interface Harness {
  plans: PlanRegistry;
  registry: ScanRegistry;
  scan: FakeScan;
  heldBy: { value: OperationKind | null };
  clock: { now: number };
  readDockerReclaimable: ReturnType<typeof vi.fn<(context: string) => Promise<Reclaimable | null>>>;
  listBuildDirCandidates: ReturnType<
    typeof vi.fn<(root: string) => Promise<readonly BuildDirCandidate[]>>
  >;
}

export function makeHarness(
  entries: readonly RegisteredItem[],
  opts: { resolveRepoCommonDir?: (realpath: string) => Promise<string | null> } = {},
): Harness {
  const registry = new ScanRegistry();
  registry.replace(entries);
  const scan = new FakeScan();
  const heldBy: { value: OperationKind | null } = { value: null };
  const clock = { now: 1_000_000 };
  let seq = 0;
  const readDockerReclaimable = vi.fn<(context: string) => Promise<Reclaimable | null>>(
    async () => ({
      builderCacheBytes: 5_000,
      imagesBytes: 7_000,
    }),
  );
  const listBuildDirCandidates = vi.fn<(root: string) => Promise<readonly BuildDirCandidate[]>>(
    async () => [
      { name: 'node_modules', path: 'node_modules' },
      { name: 'dist', path: 'packages/a/dist' },
    ],
  );
  const plans = createPlanRegistry({
    registry,
    lock: { heldBy: () => heldBy.value },
    scan,
    readDockerReclaimable,
    listBuildDirCandidates,
    ...(opts.resolveRepoCommonDir === undefined
      ? {}
      : { resolveRepoCommonDir: opts.resolveRepoCommonDir }),
    now: () => clock.now,
    newPlanId: () => `plan-${++seq}`,
  });
  return { plans, registry, scan, heldBy, clock, readDockerReclaimable, listBuildDirCandidates };
}

/** Awaits a promise or a sync call and returns the IpcError code it failed with. */
export async function errorCode(fn: () => unknown): Promise<string | undefined> {
  try {
    await fn();
  } catch (err) {
    return (err as { code?: string }).code;
  }
  return undefined;
}
