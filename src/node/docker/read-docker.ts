// Docker reader (spec 4.3): the docker CLI is the only source, run through runRead with the
// absolute docker path. The daemon identity is pinned first (active context must be a local
// unix socket), then every call passes --context <name> explicitly. Failures become a
// DockerInfo state; nothing here throws for a missing binary, a dead daemon or a timeout.
// Raw CLI output (it can contain Env, Labels and host paths) is never logged.
import { stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { DOCKER_VOLUME_NAME_RE, type DockerInfo, type DockerItem } from '@shared/contracts';
import {
  buildDockerItems,
  parseContainerInspect,
  parseContainerList,
  parseDf,
  parseDfSummary,
  parseImageList,
  parseJsonRecords,
  parseVolumeInspect,
  parseVolumeList,
  sameDockerId,
  type ContainerInspectRec,
  type LastUsed,
  type VolumeInspectRec,
} from '@lib/docker/parse-docker';
import { DOCKER_CONTEXT_NAME_RE } from '../exec/command-policy';
import { CommandRejectedError, DEFAULT_READ_TIMEOUT_MS, runRead } from '../exec/run-command';

export type RunReadFn = typeof runRead;

export const DOCKER_SHORT_TIMEOUT_MS = 10_000;
export const DOCKER_LONG_TIMEOUT_MS = 120_000;
export const DOCKER_INSPECT_CHUNK = 50;

/** Where Docker Desktop keeps the VM disk (a sparse file, so st_blocks is the real size). */
export function defaultDockerRawPath(home: string = homedir()): string {
  return path.join(home, 'Library/Containers/com.docker.docker/Data/vms/0/data/Docker.raw');
}

export interface DockerReadOptions {
  /** Absolute docker path from ToolLocator; null when docker was not found. */
  binaryPath: string | null;
  /** Injectable for tests; defaults to runRead. */
  run?: RunReadFn;
  /** Injectable Docker.raw location. */
  vmDiskPath?: string;
  signal?: AbortSignal;
  shortTimeoutMs?: number;
  longTimeoutMs?: number;
  listTimeoutMs?: number;
  inspectChunkSize?: number;
  /** Receives event names and counts only, never CLI output. */
  log?: (event: string, detail?: Record<string, string | number | boolean | null>) => void;
}

export interface DockerReadResult {
  info: DockerInfo;
  items: DockerItem[];
  /** Per-item last-used time and what it was taken from (CreatedAt or a container's FinishedAt). */
  lastUsed: Record<string, LastUsed>;
  /** true when `system df -v` failed, so sizes come only from the lists (mostly null). */
  dfFailed: boolean;
}

type FailReason = 'missing' | 'timeout' | 'exit' | 'rejected' | 'error';
type Outcome = { ok: true; stdout: string } | { ok: false; reason: FailReason };

const EMPTY_INFO: DockerInfo = {
  state: 'not_installed',
  contextName: null,
  daemonId: null,
  vmDiskBytes: null,
};

function stateFor(reason: FailReason): DockerInfo['state'] {
  if (reason === 'missing') return 'not_installed';
  if (reason === 'timeout') return 'timed_out';
  return 'not_running';
}

/** Allocated size of the (sparse) Docker.raw: st_blocks * 512, or null when absent. */
export async function readVmDiskBytes(file: string): Promise<number | null> {
  try {
    const st = await stat(file);
    return st.isFile() ? st.blocks * 512 : null;
  } catch {
    return null;
  }
}

function chunk<T>(rows: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < rows.length; i += size) out.push(rows.slice(i, i + size));
  return out;
}

/** Longest-id-wins dedupe, so short ps ids and full df ids collapse to one. */
function dedupeIds(ids: readonly string[]): string[] {
  const out: string[] = [];
  for (const id of ids) {
    const at = out.findIndex((existing) => sameDockerId(existing, id));
    if (at === -1) out.push(id);
    else if (id.length > (out[at] ?? '').length) out[at] = id;
  }
  return out;
}

export async function readDocker(opts: DockerReadOptions): Promise<DockerReadResult> {
  const run = opts.run ?? runRead;
  const shortMs = opts.shortTimeoutMs ?? DOCKER_SHORT_TIMEOUT_MS;
  const longMs = opts.longTimeoutMs ?? DOCKER_LONG_TIMEOUT_MS;
  const listMs = opts.listTimeoutMs ?? DEFAULT_READ_TIMEOUT_MS;
  const chunkSize = opts.inspectChunkSize ?? DOCKER_INSPECT_CHUNK;
  const vmDiskPath = opts.vmDiskPath ?? defaultDockerRawPath();
  const binaryPath = opts.binaryPath;

  const result = (info: DockerInfo, items: DockerItem[] = [], dfFailed = false) => {
    opts.log?.('docker.read', { state: info.state, items: items.length, dfFailed });
    return { info, items, lastUsed: {}, dfFailed } satisfies DockerReadResult;
  };

  if (binaryPath === null) return result(EMPTY_INFO);

  let pinned: string | undefined = undefined;

  async function call(argv: readonly string[], timeoutMs: number): Promise<Outcome> {
    const full = pinned === undefined ? [...argv] : ['--context', pinned, ...argv];
    try {
      const res = await run('docker', full, {
        binaryPath: binaryPath as string,
        timeoutMs,
        ...(pinned === undefined ? {} : { pinnedContext: pinned }),
        ...(opts.signal ? { signal: opts.signal } : {}),
      });
      if (res.timedOut) return { ok: false, reason: 'timeout' };
      if (res.exitCode !== 0) return { ok: false, reason: 'exit' };
      return { ok: true, stdout: res.stdout };
    } catch (err) {
      if (opts.signal?.aborted) throw err;
      if (err instanceof CommandRejectedError) return { ok: false, reason: 'rejected' };
      const message = err instanceof Error ? err.message : '';
      return { ok: false, reason: message.includes('ENOENT') ? 'missing' : 'error' };
    }
  }

  // 1. Pin the daemon identity: the active context, and only a local unix socket.
  const ctx = await call(['context', 'inspect'], shortMs);
  if (!ctx.ok) return result({ ...EMPTY_INFO, state: stateFor(ctx.reason) });
  const ctxRec = parseJsonRecords(ctx.stdout)[0];
  const rawName = typeof ctxRec?.Name === 'string' ? ctxRec.Name : null;
  const contextName = rawName !== null && DOCKER_CONTEXT_NAME_RE.test(rawName) ? rawName : null;
  const endpoints = ctxRec?.Endpoints;
  const dockerEndpoint =
    typeof endpoints === 'object' && endpoints !== null
      ? (endpoints as Record<string, unknown>).docker
      : undefined;
  const host =
    typeof dockerEndpoint === 'object' && dockerEndpoint !== null
      ? (dockerEndpoint as Record<string, unknown>).Host
      : undefined;
  if (contextName === null || typeof host !== 'string' || !host.startsWith('unix://')) {
    return result({ ...EMPTY_INFO, state: 'unsupported_context', contextName });
  }
  pinned = contextName;

  // 2. Liveness and daemon id.
  const vmDiskBytes = await readVmDiskBytes(vmDiskPath);
  const base: DockerInfo = { state: 'ok', contextName, daemonId: null, vmDiskBytes };
  const version = await call(['version', '--format', '{{.Server.Version}}'], shortMs);
  if (!version.ok) return result({ ...base, state: stateFor(version.reason) });
  const infoCall = await call(['info', '--format', '{{.ID}}'], shortMs);
  const daemonCandidate = infoCall.ok ? infoCall.stdout.trim() : '';
  const info: DockerInfo = {
    ...base,
    daemonId: /^[A-Za-z0-9:._-]{1,256}$/.test(daemonCandidate) ? daemonCandidate : null,
  };

  // 3. The data calls. df -v is separate and long; its failure leaves the lists intact.
  const [dfV, dfPlain, ps, volumeLs, imageLs] = await Promise.all([
    call(['system', 'df', '-v', '--format', 'json'], longMs),
    call(['system', 'df', '--format', '{{json .}}'], listMs),
    call(['ps', '-a', '--no-trunc', '--format', '{{json .}}'], listMs),
    call(['volume', 'ls', '--format', '{{json .}}'], listMs),
    call(['image', 'ls', '--no-trunc', '--format', '{{json .}}'], listMs),
  ]);

  const df = dfV.ok ? parseDf(dfV.stdout) : null;
  const dfFailed = df === null;
  const containers = ps.ok ? parseContainerList(ps.stdout) : null;
  const volumes = volumeLs.ok ? parseVolumeList(volumeLs.stdout) : null;
  const images = imageLs.ok ? parseImageList(imageLs.stdout) : null;

  if (dfFailed && containers === null && volumes === null && images === null) {
    const outcomes = [dfV, ps, volumeLs, imageLs];
    const timedOut = outcomes.some((o) => !o.ok && o.reason === 'timeout');
    return result({ ...info, state: timedOut ? 'timed_out' : 'not_running' }, [], true);
  }

  // 4. Inspect (plain JSON, batched). A failed batch leaves its ids uninspected -> 'unknown'.
  const containerIds = dedupeIds([
    ...(df?.containers ?? []).map((c) => c.id),
    ...(containers ?? []).map((c) => c.id),
  ]);
  const volumeNames = [
    ...new Set([...(df?.volumes ?? []), ...(volumes ?? [])].map((v) => v.name)),
  ].filter((n) => DOCKER_VOLUME_NAME_RE.test(n));

  const [containerBatches, volumeBatches] = await Promise.all([
    Promise.all(
      chunk(containerIds, chunkSize).map((ids) =>
        call(['inspect', '--type', 'container', '--', ...ids], listMs),
      ),
    ),
    Promise.all(
      chunk(volumeNames, chunkSize).map((names) =>
        call(['inspect', '--type', 'volume', '--', ...names], listMs),
      ),
    ),
  ]);
  const containerInspect: ContainerInspectRec[] = containerBatches.flatMap((b) =>
    b.ok ? parseContainerInspect(b.stdout) : [],
  );
  const volumeInspect: VolumeInspectRec[] = volumeBatches.flatMap((b) =>
    b.ok ? parseVolumeInspect(b.stdout) : [],
  );

  const built = buildDockerItems({
    df,
    images,
    containers,
    volumes,
    containerInspect,
    volumeInspect,
    reclaimable: dfPlain.ok
      ? parseDfSummary(dfPlain.stdout)
      : { builderCacheBytes: null, imagesBytes: null },
  });
  opts.log?.('docker.read', {
    state: info.state,
    items: built.items.length,
    dfFailed,
    inspectFailedBatches:
      containerBatches.filter((b) => !b.ok).length + volumeBatches.filter((b) => !b.ok).length,
  });
  return { info, items: built.items, lastUsed: built.lastUsed, dfFailed };
}
