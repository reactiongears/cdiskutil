// Defensive parsers and item assembly for the Docker reader (spec 4.3). Pure; no node:*.
//
// Docker's CLI output shape varies by version: sizes are human strings ("2.71GB") or byte
// numbers, ids may carry a sha256: prefix, df -v may be one JSON object or the Engine API
// shape, and the list commands print one JSON object per line. Every parser here ignores
// unknown fields, maps a missing or unknown size to null (never 0), and normalizes ids so
// they match DOCKER_ID_RE. Raw output is never logged; failures return null or skip the row.
import {
  DockerItemSchema,
  DockerMetaSchema,
  DOCKER_ID_RE,
  makeDockerId,
  type DockerInfo,
  type DockerItem,
  type DockerItemKind,
  type DockerMeta,
} from '@shared/contracts';
import { evaluateSafety, type SafetyItem } from '../safety/evaluate-safety';
import { detectDbSignal } from './db-detection';

// ---------------------------------------------------------------------------------------
// Record types (what the parsers emit)

export interface ImageRec {
  /** Normalized: lowercase hex, no sha256: prefix (12 or 64 chars). */
  id: string;
  /** repo:tag strings; empty for a dangling image. */
  repoTags: string[];
  createdAt: string;
  /** df Size: total including layers shared with other images. */
  sizeBytes: number | null;
  sharedBytes: number | null;
  uniqueBytes: number | null;
  /** Number of containers using the image according to df (null when unknown). */
  refCount: number | null;
}

export interface ContainerRec {
  id: string;
  name: string;
  imageName: string | null;
  createdAt: string;
  state: string | null;
  status: string | null;
  /** Writable-layer size. */
  sizeBytes: number | null;
}

export interface VolumeRec {
  name: string;
  driver: string | null;
  sizeBytes: number | null;
  /** df "Links" / UsageData.RefCount: containers using the volume (null when unknown). */
  refCount: number | null;
  createdAt: string | null;
}

export interface MountRec {
  type: string | null;
  /** Volume name for named/anonymous volume mounts. */
  name: string | null;
  /** Path inside the container. The host-side Source is never read. */
  destination: string;
}

export interface ContainerInspectRec {
  id: string;
  name: string;
  /** Full image id the container was created from. */
  imageId: string | null;
  imageName: string | null;
  createdAt: string | null;
  state: string | null;
  /** null when the container has never finished (still running or never started). */
  finishedAt: string | null;
  mounts: MountRec[];
}

export interface VolumeInspectRec {
  name: string;
  createdAt: string | null;
  driver: string | null;
}

export interface ParsedDf {
  images: ImageRec[];
  containers: ContainerRec[];
  volumes: VolumeRec[];
}

export interface Reclaimable {
  builderCacheBytes: number | null;
  imagesBytes: number | null;
}

// ---------------------------------------------------------------------------------------
// Scalars

type Rec = Record<string, unknown>;

function isRec(v: unknown): v is Rec {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Case-insensitive field lookup over alternative names; first present value wins. */
function field(o: Rec, ...names: string[]): unknown {
  const lowered = new Map<string, unknown>();
  for (const [key, value] of Object.entries(o)) lowered.set(key.toLowerCase(), value);
  for (const name of names) {
    const value = lowered.get(name.toLowerCase());
    if (value !== undefined && value !== null) return value;
  }
  return undefined;
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null;
}

const UNIT_MULTIPLIER: Record<string, number> = {
  '': 1,
  b: 1,
  k: 1e3,
  kb: 1e3,
  m: 1e6,
  mb: 1e6,
  g: 1e9,
  gb: 1e9,
  t: 1e12,
  tb: 1e12,
  p: 1e15,
  pb: 1e15,
  kib: 1024,
  mib: 1024 ** 2,
  gib: 1024 ** 3,
  tib: 1024 ** 4,
  pib: 1024 ** 5,
};

/**
 * Bytes from a docker size: a number, or a string such as "2.71GB", "4.1kB" or
 * "4.1kB (virtual 43.8MB)" (only the leading figure is used). "N/A", "-1", blanks and
 * anything unrecognized are null, never 0.
 */
export function parseSizeBytes(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value >= 0 ? Math.round(value) : null;
  }
  if (typeof value !== 'string') return null;
  const m = /^\s*(\d+(?:\.\d+)?)\s*([a-zA-Z]*)/.exec(value);
  if (m === null) return null;
  const multiplier = UNIT_MULTIPLIER[(m[2] ?? '').toLowerCase()];
  if (multiplier === undefined) return null;
  const bytes = Math.round(Number(m[1]) * multiplier);
  return Number.isFinite(bytes) ? bytes : null;
}

function parseCount(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value >= 0 ? value : null;
  }
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) return Number(value.trim());
  return null;
}

/** Strips sha256:, lowercases, and returns null unless the result matches DOCKER_ID_RE. */
export function normalizeDockerId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const id = value
    .trim()
    .replace(/^sha256:/i, '')
    .toLowerCase();
  return DOCKER_ID_RE.test(id) ? id : null;
}

/** True when one normalized id is a prefix of the other (short ps/ls ids vs full ids). */
export function sameDockerId(a: string, b: string): boolean {
  return a.startsWith(b) || b.startsWith(a);
}

function createdString(o: Rec): string {
  const created = field(o, 'CreatedAt', 'Created');
  if (typeof created === 'string') return created.slice(0, 64);
  if (typeof created === 'number' && Number.isFinite(created) && created > 0) {
    return new Date(created * 1000).toISOString();
  }
  return '';
}

function firstName(value: unknown): string | null {
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw !== 'string') return null;
  const first = (raw.split(',')[0] ?? '').replace(/^\/+/, '').trim();
  return first.length > 0 ? first : null;
}

const NONE = '<none>';

function repoTagsFrom(o: Rec): string[] {
  const tags = field(o, 'RepoTags');
  if (Array.isArray(tags)) {
    return tags.filter((t): t is string => typeof t === 'string' && !t.startsWith(`${NONE}:`));
  }
  const repo = str(field(o, 'Repository'));
  if (repo === null || repo === NONE) return [];
  const tag = str(field(o, 'Tag'));
  return [tag === null || tag === NONE ? repo : `${repo}:${tag}`];
}

/** Epoch ms from docker's "2026-11-12 23:06:29 -0800 PST" or RFC3339; null if unparseable. */
export function parseDockerTime(value: string | null | undefined): number | null {
  if (typeof value !== 'string') return null;
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(\.\d+)?\s*(Z|[+-]\d{2}:?\d{2})?/.exec(
    value,
  );
  if (m === null) return null;
  let tz = m[4] ?? 'Z';
  if (/^[+-]\d{4}$/.test(tz)) tz = `${tz.slice(0, 3)}:${tz.slice(3)}`;
  const ms = Date.parse(`${m[1]}T${m[2]}${m[3] ?? ''}${tz}`);
  return Number.isNaN(ms) ? null : ms;
}

// ---------------------------------------------------------------------------------------
// JSON framing

/** Parses a JSON array, a single object, or newline-delimited objects; skips bad lines. */
export function parseJsonRecords(text: string): Rec[] {
  const trimmed = text.trim();
  if (trimmed.length === 0) return [];
  try {
    const whole: unknown = JSON.parse(trimmed);
    if (Array.isArray(whole)) return whole.filter(isRec);
    return isRec(whole) ? [whole] : [];
  } catch {
    // fall through to one object per line
  }
  const out: Rec[] = [];
  for (const line of trimmed.split('\n')) {
    const t = line.trim();
    if (t.length === 0) continue;
    try {
      const v: unknown = JSON.parse(t);
      if (isRec(v)) out.push(v);
    } catch {
      // skip unparseable lines
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------
// Row parsers

function imageFrom(o: Rec): ImageRec | null {
  const id = normalizeDockerId(field(o, 'ID', 'Id', 'ImageID'));
  if (id === null) return null;
  const shared = parseSizeBytes(field(o, 'SharedSize'));
  const unique = parseSizeBytes(field(o, 'UniqueSize'));
  return {
    id,
    repoTags: repoTagsFrom(o),
    createdAt: createdString(o),
    sizeBytes: parseSizeBytes(field(o, 'Size', 'VirtualSize')),
    sharedBytes: shared,
    uniqueBytes: unique,
    refCount: parseCount(field(o, 'Containers')),
  };
}

function containerFrom(o: Rec): ContainerRec | null {
  const id = normalizeDockerId(field(o, 'ID', 'Id'));
  if (id === null) return null;
  return {
    id,
    name: firstName(field(o, 'Names', 'Name')) ?? id.slice(0, 12),
    imageName: str(field(o, 'Image')),
    createdAt: createdString(o),
    state: str(field(o, 'State')),
    status: str(field(o, 'Status')),
    sizeBytes: parseSizeBytes(field(o, 'Size', 'SizeRw')),
  };
}

function volumeFrom(o: Rec): VolumeRec | null {
  const name = str(field(o, 'Name'));
  if (name === null) return null;
  const usage = field(o, 'UsageData');
  const usageRec = isRec(usage) ? usage : {};
  return {
    name,
    driver: str(field(o, 'Driver')),
    sizeBytes: parseSizeBytes(field(o, 'Size') ?? field(usageRec, 'Size')),
    refCount: parseCount(field(o, 'Links') ?? field(usageRec, 'RefCount')),
    createdAt: str(field(o, 'CreatedAt')),
  };
}

function collect<T>(rows: readonly Rec[], from: (o: Rec) => T | null): T[] {
  const out: T[] = [];
  for (const row of rows) {
    const rec = from(row);
    if (rec !== null) out.push(rec);
  }
  return out;
}

function rowsOf(value: unknown): Rec[] {
  return Array.isArray(value) ? value.filter(isRec) : [];
}

/** `docker image ls --format '{{json .}}'` (NDJSON or an array). */
export function parseImageList(text: string): ImageRec[] {
  return collect(parseJsonRecords(text), imageFrom);
}

/** `docker ps -a --format '{{json .}}'`. */
export function parseContainerList(text: string): ContainerRec[] {
  return collect(parseJsonRecords(text), containerFrom);
}

/** `docker volume ls --format '{{json .}}'`. */
export function parseVolumeList(text: string): VolumeRec[] {
  return collect(parseJsonRecords(text), volumeFrom);
}

/**
 * `docker system df -v --format json`: one object with Images/Containers/Volumes (and
 * BuildCache), in either the CLI shape (human sizes, Repository/Tag, Links) or the Engine
 * API shape (numeric sizes, RepoTags, UsageData). Returns null when it is not df output.
 */
export function parseDf(text: string): ParsedDf | null {
  const records = parseJsonRecords(text);
  const root = records.length === 1 ? records[0] : undefined;
  if (root === undefined) return null;
  const images = field(root, 'Images');
  const containers = field(root, 'Containers');
  const volumes = field(root, 'Volumes');
  if (!Array.isArray(images) && !Array.isArray(containers) && !Array.isArray(volumes)) return null;
  return {
    images: collect(rowsOf(images), imageFrom),
    containers: collect(rowsOf(containers), containerFrom),
    volumes: collect(rowsOf(volumes), volumeFrom),
  };
}

/** `docker system df --format '{{json .}}'`: reclaimable bytes for images and build cache. */
export function parseDfSummary(text: string): Reclaimable {
  const out: Reclaimable = { builderCacheBytes: null, imagesBytes: null };
  for (const row of parseJsonRecords(text)) {
    const type = str(field(row, 'Type'))?.toLowerCase();
    const reclaimable = parseSizeBytes(field(row, 'Reclaimable'));
    if (type === 'images') out.imagesBytes = reclaimable;
    else if (type === 'build cache') out.builderCacheBytes = reclaimable;
  }
  return out;
}

const ZERO_TIME = /^0001-01-01/;

/** `docker inspect --type container` output. Only allowlisted fields are read. */
export function parseContainerInspect(text: string): ContainerInspectRec[] {
  const out: ContainerInspectRec[] = [];
  for (const o of parseJsonRecords(text)) {
    const id = normalizeDockerId(field(o, 'Id', 'ID'));
    if (id === null) continue;
    const state = field(o, 'State');
    const stateRec = isRec(state) ? state : {};
    const config = field(o, 'Config');
    const configRec = isRec(config) ? config : {};
    const finished = str(field(stateRec, 'FinishedAt'));
    const mounts: MountRec[] = [];
    for (const m of rowsOf(field(o, 'Mounts'))) {
      const destination = str(field(m, 'Destination'));
      if (destination === null) continue;
      mounts.push({
        type: str(field(m, 'Type')),
        name: str(field(m, 'Name')),
        destination,
      });
    }
    out.push({
      id,
      name: firstName(field(o, 'Name')) ?? id.slice(0, 12),
      imageId: normalizeDockerId(field(o, 'Image')),
      imageName: str(field(configRec, 'Image')),
      createdAt: str(field(o, 'Created')),
      state: str(field(stateRec, 'Status')),
      finishedAt: finished !== null && !ZERO_TIME.test(finished) ? finished : null,
      mounts,
    });
  }
  return out;
}

/** `docker inspect --type volume` output. */
export function parseVolumeInspect(text: string): VolumeInspectRec[] {
  const out: VolumeInspectRec[] = [];
  for (const o of parseJsonRecords(text)) {
    const name = str(field(o, 'Name'));
    if (name === null) continue;
    out.push({ name, createdAt: str(field(o, 'CreatedAt')), driver: str(field(o, 'Driver')) });
  }
  return out;
}

// ---------------------------------------------------------------------------------------
// Merging

function mergeBy<T>(
  rows: readonly T[],
  same: (a: T, b: T) => boolean,
  merge: (first: T, later: T) => T,
): T[] {
  const out: T[] = [];
  for (const row of rows) {
    const at = out.findIndex((existing) => same(existing, row));
    if (at === -1) out.push(row);
    else out[at] = merge(out[at] as T, row);
  }
  return out;
}

function mergeImages(rows: readonly ImageRec[]): ImageRec[] {
  return mergeBy(
    rows,
    (a, b) => sameDockerId(a.id, b.id),
    (a, b) => ({
      id: a.id.length >= b.id.length ? a.id : b.id,
      repoTags: [...new Set([...a.repoTags, ...b.repoTags])],
      createdAt: a.createdAt || b.createdAt,
      sizeBytes: a.sizeBytes ?? b.sizeBytes,
      sharedBytes: a.sharedBytes ?? b.sharedBytes,
      uniqueBytes: a.uniqueBytes ?? b.uniqueBytes,
      refCount: a.refCount ?? b.refCount,
    }),
  );
}

function mergeContainers(rows: readonly ContainerRec[]): ContainerRec[] {
  return mergeBy(
    rows,
    (a, b) => sameDockerId(a.id, b.id),
    (a, b) => ({
      id: a.id.length >= b.id.length ? a.id : b.id,
      name: a.name,
      imageName: a.imageName ?? b.imageName,
      createdAt: a.createdAt || b.createdAt,
      state: a.state ?? b.state,
      status: a.status ?? b.status,
      sizeBytes: a.sizeBytes ?? b.sizeBytes,
    }),
  );
}

function mergeVolumes(rows: readonly VolumeRec[]): VolumeRec[] {
  return mergeBy(
    rows,
    (a, b) => a.name === b.name,
    (a, b) => ({
      name: a.name,
      driver: a.driver ?? b.driver,
      sizeBytes: a.sizeBytes ?? b.sizeBytes,
      refCount: a.refCount ?? b.refCount,
      createdAt: a.createdAt ?? b.createdAt,
    }),
  );
}

// ---------------------------------------------------------------------------------------
// Item assembly

export type LastUsedSource = 'created_at' | 'container_finished_at';

export interface LastUsed {
  at: string;
  source: LastUsedSource;
}

export interface DockerSnapshot {
  /** `system df -v`; null when it failed (sizes then come only from the lists, or are null). */
  df: ParsedDf | null;
  /** The ls/ps lists; null when that call failed. */
  images: ImageRec[] | null;
  containers: ContainerRec[] | null;
  volumes: VolumeRec[] | null;
  /** Records from the inspect batches that succeeded; missing ids mean the inspect failed. */
  containerInspect: readonly ContainerInspectRec[];
  volumeInspect: readonly VolumeInspectRec[];
  reclaimable: Reclaimable;
}

export interface BuiltDockerItems {
  items: DockerItem[];
  /** CreatedAt or the referencing containers' FinishedAt, labelled with its source. */
  lastUsed: Record<string, LastUsed>;
}

const META_STRING_MAX = 64;
const META_ARRAY_MAX = 100;

function strip<T extends object>(o: T): T {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
}

/** Builds meta only through the strict schema, so no other key can be stored. */
function buildMeta(input: DockerMeta): DockerMeta {
  const parsed = DockerMetaSchema.safeParse(strip(input));
  return parsed.success ? parsed.data : {};
}

function pickLastUsed(createdAt: string, finishedAts: readonly (string | null)[]): LastUsed {
  let best: LastUsed = { at: createdAt, source: 'created_at' };
  let bestMs = parseDockerTime(createdAt);
  for (const finished of finishedAts) {
    if (finished === null) continue;
    const ms = parseDockerTime(finished);
    if (ms !== null && (bestMs === null || ms > bestMs)) {
      best = { at: finished.slice(0, META_STRING_MAX), source: 'container_finished_at' };
      bestMs = ms;
    }
  }
  return best;
}

function uniqueSlice(values: readonly string[], maxLen: number): string[] {
  return [...new Set(values)].slice(0, META_ARRAY_MAX).map((v) => v.slice(0, maxLen));
}

const ACTIVE_STATES = new Set(['running', 'restarting', 'paused']);
const INACTIVE_STATES = new Set(['created', 'exited', 'dead', 'removing']);

function containerInUse(state: string | null): boolean | 'unknown' {
  if (state === null) return 'unknown';
  const s = state.toLowerCase();
  if (ACTIVE_STATES.has(s)) return true;
  return INACTIVE_STATES.has(s) ? false : 'unknown';
}

/**
 * Assembles DockerItems from the parsed CLI output. Pure.
 *
 * Sizes: image items carry df's unique size (falling back to its total), never a sum across
 * images; shared and total sizes stay in meta. inUse: referenced by any container (running
 * or stopped); images match by the containers' ImageID, volumes by mount Name. When a
 * container could not be inspected, anything without positive evidence is 'unknown'.
 */
export function buildDockerItems(snapshot: DockerSnapshot): BuiltDockerItems {
  const { df } = snapshot;
  const images = mergeImages([...(df?.images ?? []), ...(snapshot.images ?? [])]);
  const containers = mergeContainers([...(df?.containers ?? []), ...(snapshot.containers ?? [])]);
  const volumes = mergeVolumes([...(df?.volumes ?? []), ...(snapshot.volumes ?? [])]);

  const inspected = containers.flatMap((c) => {
    const rec = snapshot.containerInspect.find((i) => sameDockerId(i.id, c.id));
    return rec === undefined ? [] : [{ container: c, inspect: rec }];
  });
  const containerListKnown = snapshot.containers !== null || df !== null;
  const containersKnown = containerListKnown && inspected.length === containers.length;

  const items: DockerItem[] = [];
  const lastUsed: Record<string, LastUsed> = {};

  const finish = (
    dockerKind: DockerItemKind,
    dockerId: string,
    fields: Omit<DockerItem, 'itemId' | 'dockerKind' | 'dockerId' | 'safety'>,
    databaseSignal: boolean,
    used: LastUsed | null,
  ): void => {
    let itemId: string;
    try {
      itemId = makeDockerId(dockerKind, dockerId);
    } catch {
      return; // an id that cannot be an ItemId never reaches a command
    }
    const base = { itemId, dockerKind, dockerId, ...fields };
    const safety = evaluateSafety(base as SafetyItem, {
      kind: 'docker',
      dockerKind,
      inUse: fields.inUse,
      databaseSignal,
      daemonOk: true,
    });
    const item = DockerItemSchema.safeParse({ ...base, safety });
    if (!item.success) return;
    items.push(item.data);
    if (used !== null) lastUsed[itemId] = used;
  };

  for (const image of images) {
    const refs = inspected.filter(
      (i) => i.inspect.imageId !== null && sameDockerId(i.inspect.imageId, image.id),
    );
    const referenced = refs.length > 0 || (image.refCount ?? 0) > 0;
    const inUse: boolean | 'unknown' = referenced ? true : containersKnown ? false : 'unknown';
    const used = pickLastUsed(
      image.createdAt,
      refs.map((r) => r.inspect.finishedAt),
    );
    finish(
      'image',
      image.id,
      {
        name: (image.repoTags[0] ?? image.id.slice(0, 12)).slice(0, 512),
        sizeBytes: image.uniqueBytes ?? image.sizeBytes,
        inUse,
        createdAt: image.createdAt,
        meta: buildMeta({
          repoTags: image.repoTags.slice(0, 50).map((t) => t.slice(0, 512)),
          dangling: image.repoTags.length === 0,
          createdAt: image.createdAt,
          lastUsedAt: used.at,
          refCount: image.refCount ?? undefined,
          containerCount: refs.length,
          sizeBytes: image.sizeBytes ?? undefined,
          sharedSizeBytes: image.sharedBytes ?? undefined,
          uniqueSizeBytes: image.uniqueBytes ?? undefined,
          referencedByContainers: uniqueSlice(
            refs.map((r) => r.container.name),
            256,
          ),
        }),
      },
      false,
      used,
    );
  }

  for (const container of containers) {
    const rec = inspected.find((i) => i.container === container)?.inspect;
    const destinations = rec?.mounts.map((m) => m.destination) ?? [];
    const imageName = container.imageName ?? rec?.imageName ?? undefined;
    const createdAt = container.createdAt || rec?.createdAt?.slice(0, 64) || '';
    const used = pickLastUsed(createdAt, [rec?.finishedAt ?? null]);
    finish(
      'container',
      container.id,
      {
        name: container.name.slice(0, 512),
        sizeBytes: container.sizeBytes,
        inUse: containerInUse(container.state ?? rec?.state ?? null),
        createdAt,
        meta: buildMeta({
          imageName: imageName?.slice(0, 512),
          createdAt,
          lastUsedAt: used.at,
          state: (container.state ?? rec?.state ?? undefined)?.slice(0, 64),
          status: container.status?.slice(0, 256),
          sizeBytes: container.sizeBytes ?? undefined,
          mountDestinations: uniqueSlice(destinations, 1024),
        }),
      },
      false,
      used,
    );
  }

  for (const volume of volumes) {
    const refs = inspected.filter((i) => i.inspect.mounts.some((m) => m.name === volume.name));
    const referenced = refs.length > 0 || (volume.refCount ?? 0) > 0;
    const inUse: boolean | 'unknown' = referenced ? true : containersKnown ? false : 'unknown';
    const destinations = refs.flatMap((r) =>
      r.inspect.mounts.filter((m) => m.name === volume.name).map((m) => m.destination),
    );
    const imageNames = refs.flatMap((r) => {
      const name = r.container.imageName ?? r.inspect.imageName;
      return name === null ? [] : [name];
    });
    const createdAt =
      volume.createdAt ??
      snapshot.volumeInspect.find((v) => v.name === volume.name)?.createdAt ??
      '';
    const used = pickLastUsed(
      createdAt,
      refs.map((r) => r.inspect.finishedAt),
    );
    const signal = detectDbSignal({
      volumeName: volume.name,
      mountDestinations: destinations,
      imageNames,
    });
    finish(
      'volume',
      volume.name,
      {
        name: volume.name.slice(0, 512),
        sizeBytes: volume.sizeBytes,
        inUse,
        createdAt: createdAt.slice(0, 64),
        meta: buildMeta({
          driver: volume.driver?.slice(0, 64),
          createdAt: createdAt.slice(0, 64),
          lastUsedAt: used.at,
          refCount: volume.refCount ?? undefined,
          containerCount: refs.length,
          sizeBytes: volume.sizeBytes ?? undefined,
          mountDestinations: uniqueSlice(destinations, 1024),
          referencedByContainers: uniqueSlice(
            refs.map((r) => r.container.name),
            256,
          ),
        }),
      },
      signal !== null,
      used,
    );
  }

  const actions: Array<{
    id: 'builder-prune' | 'image-prune';
    name: string;
    bytes: number | null;
  }> = [
    { id: 'builder-prune', name: 'Build cache', bytes: snapshot.reclaimable.builderCacheBytes },
    { id: 'image-prune', name: 'Unused images', bytes: snapshot.reclaimable.imagesBytes },
  ];
  for (const action of actions) {
    finish(
      'action',
      action.id,
      { name: action.name, sizeBytes: action.bytes, inUse: false, createdAt: '', meta: {} },
      false,
      null,
    );
  }

  return { items, lastUsed };
}

/** Item fingerprint: id + CreatedAt + contextName + daemonId (spec 5.2). */
export function dockerFingerprint(
  item: Pick<DockerItem, 'dockerKind' | 'dockerId' | 'createdAt'>,
  info: Pick<DockerInfo, 'contextName' | 'daemonId'>,
): string {
  return [
    'dk',
    item.dockerKind,
    item.dockerId,
    item.createdAt,
    info.contextName ?? '',
    info.daemonId ?? '',
  ].join('|');
}
