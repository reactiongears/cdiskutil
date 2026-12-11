// Maps scan items to and from CacheStore rows (spec 4). The row columns hold what the schema
// names; everything else an item needs to be rebuilt lives in a versioned JSON envelope in the
// flags_json / breakdown_json / meta_json columns. Envelopes are strict-parsed on the way back,
// so a row written by another version or damaged on disk reads as a miss instead of a bad item.
import { z } from 'zod';
import {
  BREAKDOWN_MAX_ENTRIES,
  BreakdownEntrySchema,
  BuildDirEntrySchema,
  DockerItemKindSchema,
  DockerMetaSchema,
  LastTouchedSourceSchema,
  makeDockerId,
  OperationInProgressSchema,
  WorktreeFlagsSchema,
  type DockerItem,
  type WorktreeItem,
} from '@shared/contracts';
import type { DockerItemRow, WorktreeScanRow } from '../cache/cache-store';

const ByteCount = z.number().int().nonnegative();

const WorktreeEnvelopeSchema = z.strictObject({
  v: z.literal(1),
  repo: z.string().max(1024),
  flags: WorktreeFlagsSchema,
  dirtyFileCount: ByteCount,
  operationInProgress: OperationInProgressSchema.nullable(),
  lastTouchedSource: LastTouchedSourceSchema,
  ahead: ByteCount.nullable(),
  behind: ByteCount.nullable(),
  volumeMounted: z.boolean(),
  fingerprint: z.string().min(1).max(128),
});

const BreakdownEnvelopeSchema = z.strictObject({
  breakdown: z.array(BreakdownEntrySchema).max(BREAKDOWN_MAX_ENTRIES),
  buildDirs: z.array(BuildDirEntrySchema).max(1000),
});

const DockerEnvelopeSchema = z.strictObject({
  v: z.literal(1),
  meta: DockerMetaSchema,
  inUse: z.union([z.boolean(), z.literal('unknown')]),
  createdAt: z.string().max(64),
  /** The database signal the verdict was based on; kept so a cached item re-evaluates the same. */
  databaseSignal: z.boolean(),
});

export type WorktreeBase = Omit<WorktreeItem, 'safety'>;
export type DockerBase = Omit<DockerItem, 'safety'>;

export interface CachedWorktree {
  itemId: string;
  repoCommonDir: string;
  fingerprint: string;
  volumeMounted: boolean;
  scannedAt: number;
  base: WorktreeBase;
}

export interface CachedDocker {
  scannedAt: number;
  databaseSignal: boolean;
  base: DockerBase;
}

export function encodeWorktreeRow(
  item: WorktreeItem,
  extra: { repoCommonDir: string; fingerprint: string; volumeMounted: boolean; scannedAt: number },
): WorktreeScanRow {
  const envelope: z.infer<typeof WorktreeEnvelopeSchema> = {
    v: 1,
    repo: item.repo,
    flags: item.flags,
    dirtyFileCount: item.dirtyFileCount,
    operationInProgress: item.operationInProgress,
    lastTouchedSource: item.lastTouchedSource,
    ahead: item.ahead,
    behind: item.behind,
    volumeMounted: extra.volumeMounted,
    fingerprint: extra.fingerprint,
  };
  return {
    itemId: item.itemId,
    path: item.path,
    repoCommonDir: extra.repoCommonDir,
    headSha: item.headSha,
    branch: item.branch,
    flagsJson: JSON.stringify(envelope),
    sizeBytes: item.sizeBytes,
    breakdownJson: JSON.stringify({ breakdown: item.breakdown, buildDirs: item.buildDirs }),
    lastModified: item.lastTouched,
    scannedAt: extra.scannedAt,
  };
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export function decodeWorktreeRow(row: WorktreeScanRow): CachedWorktree | null {
  const envelope = WorktreeEnvelopeSchema.safeParse(parseJson(row.flagsJson));
  const breakdown = BreakdownEnvelopeSchema.safeParse(parseJson(row.breakdownJson));
  if (!envelope.success || !breakdown.success) return null;
  const e = envelope.data;
  return {
    itemId: row.itemId,
    repoCommonDir: row.repoCommonDir,
    fingerprint: e.fingerprint,
    volumeMounted: e.volumeMounted,
    scannedAt: row.scannedAt,
    base: {
      itemId: row.itemId,
      path: row.path,
      repo: e.repo,
      branch: row.branch,
      headSha: row.headSha,
      flags: e.flags,
      dirtyFileCount: e.dirtyFileCount,
      operationInProgress: e.operationInProgress,
      lastTouched: row.lastModified,
      lastTouchedSource: e.lastTouchedSource,
      sizeBytes: row.sizeBytes,
      breakdown: breakdown.data.breakdown,
      buildDirs: breakdown.data.buildDirs,
      ahead: e.ahead,
      behind: e.behind,
    },
  };
}

/** The scanner folds the database signal into the verdict's reasons; read it back from there. */
export function hasDatabaseSignal(item: Pick<DockerItem, 'safety'>): boolean {
  return (
    item.safety.reasons.includes('database_volume') ||
    item.safety.reasons.includes('database_image')
  );
}

export function encodeDockerRow(item: DockerItem, scannedAt: number): DockerItemRow {
  const envelope: z.infer<typeof DockerEnvelopeSchema> = {
    v: 1,
    meta: item.meta,
    inUse: item.inUse,
    createdAt: item.createdAt,
    databaseSignal: hasDatabaseSignal(item),
  };
  return {
    kind: item.dockerKind,
    id: item.dockerId,
    name: item.name,
    sizeBytes: item.sizeBytes,
    metaJson: JSON.stringify(envelope),
    verdict: item.safety.verdict,
    scannedAt,
  };
}

export function decodeDockerRow(row: DockerItemRow): CachedDocker | null {
  const kind = DockerItemKindSchema.safeParse(row.kind);
  const envelope = DockerEnvelopeSchema.safeParse(parseJson(row.metaJson));
  if (!kind.success || !envelope.success) return null;
  let itemId: string;
  try {
    itemId = makeDockerId(kind.data, row.id);
  } catch {
    return null;
  }
  return {
    scannedAt: row.scannedAt,
    databaseSignal: envelope.data.databaseSignal,
    base: {
      itemId,
      dockerKind: kind.data,
      dockerId: row.id,
      name: row.name,
      sizeBytes: row.sizeBytes,
      inUse: envelope.data.inUse,
      createdAt: envelope.data.createdAt,
      meta: envelope.data.meta,
    },
  };
}
