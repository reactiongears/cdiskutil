// Execute-time Docker re-checks for the cleanup executor (spec 5.2). Read-only: every call
// here is an allowlisted docker read through runRead. Nothing in this module can mutate, and it
// does not import the mutation gate; executor.ts runs the commands.
//
// The plan registry's Docker fingerprint is only `id:CreatedAt`; it does not cover the daemon.
// So before any Docker mutation the executor calls verifyDaemon, which re-reads the active
// context (name and local unix endpoint) and the daemon ID behind it and compares both with
// what the scan pinned. Then, per item, resolveDockerItem re-resolves the id by inspect,
// compares CreatedAt, and re-reads whether anything still uses the item.
import {
  normalizeDockerId,
  parseDockerTime,
  parseJsonRecords,
  parseSizeBytes,
  sameDockerId,
} from '@lib/docker/parse-docker';
import type { DockerItemKind } from '@shared/contracts';
import { DOCKER_ID_RE, DOCKER_VOLUME_NAME_RE } from '@shared/contracts/policy';
import { DOCKER_CONTEXT_NAME_RE } from '@node/exec/command-policy';
import type { CommandResult, RunReadOptions } from '@node/exec/run-command';

export type DockerReadFn = (
  tool: 'docker',
  argv: readonly string[],
  opts: RunReadOptions,
) => Promise<CommandResult>;

export const DOCKER_RECHECK_TIMEOUT_MS = 15_000;

/** What the scan pinned: the active context and the daemon behind it. */
export interface PinnedDaemon {
  contextName: string | null;
  daemonId: string | null;
}

export type DaemonCheck = { ok: true; context: string } | { ok: false; why: string };

/** The fresh state of one Docker item. */
export type DockerRecheck =
  | { state: 'gone' }
  /** The item could not be re-read, or it is not the item the plan was built from. */
  | { state: 'changed'; why: string }
  | { state: 'present'; inUse: boolean | 'unknown' };

type Rec = Record<string, unknown>;

function isRec(value: unknown): value is Rec {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** `docker inspect` exits 1 with "No such object" (or "No such image/container/volume"). */
export function isNoSuchObject(res: Pick<CommandResult, 'exitCode' | 'stderr'>): boolean {
  return res.exitCode !== 0 && /no such (object|container|image|volume)/i.test(res.stderr);
}

/**
 * CreatedAt strings come from different listings (ps/image ls print "2026-11-12 23:06:29
 * -0800 PST", inspect prints RFC3339 with nanoseconds), so equality is the exact string or the
 * same instant at second precision. An empty or unparseable value only matches itself.
 */
export function sameCreatedAt(registered: string, fresh: string | null): boolean {
  if (fresh === null) return false;
  if (registered === fresh) return true;
  const a = parseDockerTime(registered);
  const b = parseDockerTime(fresh);
  return a !== null && b !== null && Math.floor(a / 1000) === Math.floor(b / 1000);
}

function str(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

async function read(
  run: DockerReadFn,
  argv: readonly string[],
  binaryPath: string,
  pinnedContext: string | undefined,
): Promise<CommandResult | null> {
  try {
    const res = await run('docker', argv, {
      binaryPath,
      timeoutMs: DOCKER_RECHECK_TIMEOUT_MS,
      ...(pinnedContext === undefined ? {} : { pinnedContext }),
    });
    return res.timedOut ? null : res;
  } catch {
    return null;
  }
}

/**
 * Re-verifies the daemon identity the scan pinned: the active context still has the pinned
 * name and a local unix endpoint, and `info` through it reports the pinned daemon ID. Any read
 * failure, missing pin or difference fails.
 */
export async function verifyDaemon(
  run: DockerReadFn,
  binaryPath: string,
  pinned: PinnedDaemon,
): Promise<DaemonCheck> {
  const context = pinned.contextName;
  if (context === null || !DOCKER_CONTEXT_NAME_RE.test(context)) {
    return { ok: false, why: 'no pinned context' };
  }
  if (pinned.daemonId === null || pinned.daemonId.length === 0) {
    return { ok: false, why: 'no pinned daemon id' };
  }

  const ctx = await read(run, ['context', 'inspect'], binaryPath, undefined);
  if (ctx === null || ctx.exitCode !== 0) return { ok: false, why: 'context inspect failed' };
  const rec = parseJsonRecords(ctx.stdout)[0];
  const name = str(rec?.Name);
  const endpoints = rec?.Endpoints;
  const dockerEndpoint = isRec(endpoints) ? endpoints.docker : undefined;
  const host = isRec(dockerEndpoint) ? str(dockerEndpoint.Host) : null;
  if (name !== context) return { ok: false, why: 'active context changed' };
  if (host === null || !host.startsWith('unix://')) {
    return { ok: false, why: 'context is not a local socket' };
  }

  const info = await read(
    run,
    ['--context', context, 'info', '--format', '{{.ID}}'],
    binaryPath,
    context,
  );
  if (info === null || info.exitCode !== 0) return { ok: false, why: 'docker info failed' };
  if (info.stdout.trim() !== pinned.daemonId) return { ok: false, why: 'daemon id changed' };
  return { ok: true, context };
}

/** Container ids that `ps -a --filter <filter>` lists; null when the read failed. */
async function listUsers(
  run: DockerReadFn,
  binaryPath: string,
  context: string,
  filter: string,
): Promise<string[] | null> {
  const res = await read(
    run,
    ['--context', context, 'ps', '-a', '--no-trunc', '--filter', filter, '--format', '{{.ID}}'],
    binaryPath,
    context,
  );
  if (res === null || res.exitCode !== 0) return null;
  return res.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function usersToInUse(users: string[] | null): boolean | 'unknown' {
  return users === null ? 'unknown' : users.length > 0;
}

function containerInUse(rec: Rec): boolean | 'unknown' {
  const state = rec.State;
  if (!isRec(state)) return 'unknown';
  if (state.Running === true || state.Paused === true || state.Restarting === true) return true;
  const status = str(state.Status);
  if (status === 'exited' || status === 'created' || status === 'dead') return false;
  if (status === 'running' || status === 'paused' || status === 'restarting') return true;
  return 'unknown';
}

/**
 * Re-resolves one container, image or volume through the verified context: inspect must
 * return exactly the planned object (same id or name, same CreatedAt), and its users are read
 * again (`ps -a --filter ancestor=<id>` for images, `--filter volume=<name>` for volumes, the
 * container's own state for containers). Bulk actions have nothing to re-resolve.
 */
export async function resolveDockerItem(
  run: DockerReadFn,
  binaryPath: string,
  context: string,
  item: { dockerKind: DockerItemKind; dockerId: string; createdAt: string },
): Promise<DockerRecheck> {
  const { dockerKind, dockerId } = item;
  if (dockerKind === 'action') return { state: 'present', inUse: false };
  if (dockerKind === 'volume') {
    if (dockerId.startsWith('-') || !DOCKER_VOLUME_NAME_RE.test(dockerId)) {
      return { state: 'changed', why: 'invalid volume name' };
    }
  } else if (!DOCKER_ID_RE.test(dockerId)) {
    return { state: 'changed', why: 'invalid id' };
  }

  const res = await read(
    run,
    ['--context', context, 'inspect', '--type', dockerKind, '--', dockerId],
    binaryPath,
    context,
  );
  if (res === null) return { state: 'changed', why: 'inspect failed' };
  if (isNoSuchObject(res)) return { state: 'gone' };
  if (res.exitCode !== 0) return { state: 'changed', why: 'inspect failed' };
  const records = parseJsonRecords(res.stdout);
  const rec = records[0];
  if (records.length !== 1 || rec === undefined) {
    return { state: 'changed', why: 'inspect returned no single object' };
  }

  if (dockerKind === 'volume') {
    if (str(rec.Name) !== dockerId) return { state: 'changed', why: 'volume name differs' };
    if (!sameCreatedAt(item.createdAt, str(rec.CreatedAt))) {
      return { state: 'changed', why: 'created time differs' };
    }
    const users = await listUsers(run, binaryPath, context, `volume=${dockerId}`);
    return { state: 'present', inUse: usersToInUse(users) };
  }

  const freshId = normalizeDockerId(rec.Id ?? rec.ID);
  // The planned id may be a prefix of the full id, never the other way round.
  if (freshId === null || !sameDockerId(freshId, dockerId) || !freshId.startsWith(dockerId)) {
    return { state: 'changed', why: 'id differs' };
  }
  if (!sameCreatedAt(item.createdAt, str(rec.Created) ?? str(rec.CreatedAt))) {
    return { state: 'changed', why: 'created time differs' };
  }
  if (dockerKind === 'container') return { state: 'present', inUse: containerInUse(rec) };
  const users = await listUsers(run, binaryPath, context, `ancestor=${freshId}`);
  return { state: 'present', inUse: usersToInUse(users) };
}

/** Bytes from the "Total reclaimed space: 1.2GB" line of a prune; null when absent. */
export function parseReclaimedSpace(stdout: string): number | null {
  const m = /Total reclaimed space:\s*([0-9.]+\s*[A-Za-z]*)/.exec(stdout);
  return m === null ? null : parseSizeBytes(m[1] as string);
}
