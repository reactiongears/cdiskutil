import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DockerMetaSchema, DOCKER_ID_RE, type DockerItem } from '@shared/contracts';
import { detectDbSignal, matchesDbImageName, matchesDbMountPath } from '../db-detection';
import {
  buildDockerItems,
  dockerFingerprint,
  normalizeDockerId,
  parseContainerInspect,
  parseContainerList,
  parseDf,
  parseDfSummary,
  parseImageList,
  parseSizeBytes,
  parseVolumeInspect,
  parseVolumeList,
  type DockerSnapshot,
} from '../parse-docker';

const FIXTURES = resolve(import.meta.dirname, '../../../../tests/fixtures/docker');
const text = (name: string): string => readFileSync(resolve(FIXTURES, name), 'utf8');
const lists = JSON.parse(text('cli-lists.json')) as Record<string, string>;

const id = (pair: string): string => pair.repeat(32);
const IMG = {
  pg: id('a1'),
  node: id('b2'),
  dangling: id('c3'),
  alpine: id('d4'),
  mystery: id('1b'),
  redis: id('2c'),
};
const CTR = { db: id('e5'), web: id('f6'), data: id('0a'), cache: id('3d') };

function snapshot(overrides: Partial<DockerSnapshot> = {}): DockerSnapshot {
  return {
    df: parseDf(text('df-v.json')),
    images: parseImageList(lists.images ?? ''),
    containers: parseContainerList(lists.ps ?? ''),
    volumes: parseVolumeList(lists.volumes ?? ''),
    containerInspect: parseContainerInspect(lists.containerInspect ?? ''),
    volumeInspect: parseVolumeInspect(lists.volumeInspect ?? ''),
    reclaimable: parseDfSummary(lists.systemDf ?? ''),
    ...overrides,
  };
}

function find(items: DockerItem[], kind: DockerItem['dockerKind'], dockerId: string): DockerItem {
  const item = items.find((i) => i.dockerKind === kind && i.dockerId === dockerId);
  if (item === undefined) throw new Error(`missing ${kind} ${dockerId}`);
  return item;
}

describe('parseSizeBytes', () => {
  it('reads human sizes with decimal units and numbers', () => {
    expect(parseSizeBytes('2.71GB')).toBe(2_710_000_000);
    expect(parseSizeBytes('4.1kB')).toBe(4100);
    expect(parseSizeBytes('0B')).toBe(0);
    expect(parseSizeBytes('4.1kB (virtual 43.8MB)')).toBe(4100);
    expect(parseSizeBytes('1MiB')).toBe(1_048_576);
    expect(parseSizeBytes(1234)).toBe(1234);
  });

  it('maps N/A, negatives, blanks and junk to null, never 0', () => {
    for (const v of ['N/A', '-1', '', '  ', 'abc', '5 parsecs', -1, NaN, null, undefined, {}]) {
      expect(parseSizeBytes(v)).toBeNull();
    }
  });
});

describe('normalizeDockerId', () => {
  it('strips sha256:, lowercases, and rejects anything outside DOCKER_ID_RE', () => {
    expect(normalizeDockerId(`sha256:${IMG.pg.toUpperCase()}`)).toBe(IMG.pg);
    expect(normalizeDockerId(' ABCDEF123456 ')).toBe('abcdef123456');
    expect(normalizeDockerId('short')).toBeNull();
    expect(normalizeDockerId('g'.repeat(64))).toBeNull();
    expect(normalizeDockerId(`${'a'.repeat(65)}`)).toBeNull();
    expect(normalizeDockerId(42)).toBeNull();
  });
});

describe('parseDf (two CLI output shapes)', () => {
  it('parses the CLI shape: human sizes, sha256: ids, Repository/Tag, Links', () => {
    const df = parseDf(text('df-v.json'));
    expect(df).not.toBeNull();
    const pg = df?.images.find((i) => i.id === IMG.pg);
    expect(pg).toMatchObject({
      repoTags: ['postgres:16'],
      sizeBytes: 679_000_000,
      sharedBytes: 0,
      uniqueBytes: 679_200_000,
      refCount: 1,
    });
    const dangling = df?.images.find((i) => i.id === IMG.dangling);
    expect(dangling).toMatchObject({ repoTags: [], sharedBytes: null, uniqueBytes: null });
    expect(df?.volumes.find((v) => v.name === 'redis_cache')?.sizeBytes).toBeNull();
    expect(df?.volumes.find((v) => v.name === 'orphan_vol')).toMatchObject({
      sizeBytes: 0,
      refCount: 0,
    });
  });

  it('parses the Engine-API shape: numeric sizes, RepoTags, UsageData, epoch Created', () => {
    const df = parseDf(text('df-v-alt.json'));
    expect(df?.images).toHaveLength(3);
    const pg = df?.images.find((i) => i.id === IMG.pg);
    expect(pg).toMatchObject({
      repoTags: ['postgres:16'],
      sizeBytes: 679_000_000,
      sharedBytes: null, // -1 means unknown
      refCount: 1,
    });
    expect(pg?.createdAt).toBe(new Date(1_763_000_000 * 1000).toISOString());
    expect(df?.images.find((i) => i.id === IMG.dangling)?.repoTags).toEqual([]);
    expect(df?.images.find((i) => i.id === IMG.alpine)?.sizeBytes).toBeNull();
    expect(df?.containers[0]).toMatchObject({ name: 'app-db', state: 'running', sizeBytes: 63 });
    expect(df?.volumes.find((v) => v.name === 'pgdata')).toMatchObject({
      sizeBytes: 312_000_000,
      refCount: 1,
    });
    expect(df?.volumes.find((v) => v.name === 'orphan_vol')).toMatchObject({
      sizeBytes: null,
      refCount: null,
    });
  });

  it('ignores unknown fields and every parsed id matches DOCKER_ID_RE', () => {
    for (const name of ['df-v.json', 'df-v-alt.json']) {
      const df = parseDf(text(name));
      for (const rec of [...(df?.images ?? []), ...(df?.containers ?? [])]) {
        expect(rec.id).toMatch(DOCKER_ID_RE);
        expect(Object.keys(rec)).not.toContain('FutureField');
      }
    }
    for (const rec of parseImageList(lists.images ?? '')) expect(rec.id).toMatch(DOCKER_ID_RE);
    for (const rec of parseContainerList(lists.ps ?? '')) expect(rec.id).toMatch(DOCKER_ID_RE);
  });

  it('returns null for output that is not df JSON, without throwing', () => {
    expect(parseDf('')).toBeNull();
    expect(parseDf('not json')).toBeNull();
    expect(parseDf('[1,2]')).toBeNull();
    expect(parseDf('{"unrelated":true}')).toBeNull();
  });
});

describe('list parsers', () => {
  it('reads NDJSON and arrays, skips bad lines and rows without a valid id', () => {
    const mixed = `${JSON.stringify({ ID: 'aaaaaaaaaaaa', Repository: 'x', Tag: '1' })}\nnot json\n${JSON.stringify({ ID: 'zz' })}\n`;
    expect(parseImageList(mixed).map((i) => i.id)).toEqual(['aaaaaaaaaaaa']);
    expect(parseImageList(JSON.stringify([{ ID: 'bbbbbbbbbbbb' }]))).toHaveLength(1);
    expect(parseImageList('')).toEqual([]);
  });

  it('maps ps and volume ls rows (size "N/A" and "(virtual ...)" handled)', () => {
    const ps = parseContainerList(lists.ps ?? '');
    expect(ps).toHaveLength(4);
    expect(ps[0]).toMatchObject({ name: 'app-db', state: 'running', sizeBytes: 63 });
    expect(ps[3]?.sizeBytes).toBeNull();
    const vols = parseVolumeList(lists.volumes ?? '');
    expect(vols.find((v) => v.name === 'pgdata')?.sizeBytes).toBeNull();
  });

  it('parses df summary reclaimable figures', () => {
    expect(parseDfSummary(lists.systemDf ?? '')).toEqual({
      builderCacheBytes: 2_500_000_000,
      imagesBytes: 21_670_000_000,
    });
    expect(parseDfSummary('garbage')).toEqual({ builderCacheBytes: null, imagesBytes: null });
  });
});

describe('inspect parsers', () => {
  it('keeps only allowlisted fields: no Env, Labels or mount Source', () => {
    const recs = parseContainerInspect(lists.containerInspect ?? '');
    expect(recs).toHaveLength(4);
    const serialized = JSON.stringify(recs);
    for (const secret of [
      'hunter2',
      'Env',
      'Labels',
      'Source',
      '/secret-project',
      '/var/lib/docker',
    ]) {
      expect(serialized).not.toContain(secret);
    }
    const web = recs.find((r) => r.id === CTR.web);
    expect(web?.imageId).toBe(IMG.node);
    expect(web?.finishedAt).toBe('2026-11-22T08:30:00.5Z');
    expect(web?.mounts.map((m) => m.destination)).toEqual(['/cache', '/app']);
    // A container that never finished has no FinishedAt.
    expect(recs.find((r) => r.id === CTR.db)?.finishedAt).toBeNull();
  });

  it('parses volume inspect', () => {
    expect(parseVolumeInspect(lists.volumeInspect ?? '')[0]).toEqual({
      name: 'pgdata',
      createdAt: '2026-05-28T09:20:32Z',
      driver: 'local',
    });
  });
});

describe('db-detection', () => {
  it('matches mount destinations exactly and below a data directory', () => {
    expect(matchesDbMountPath('/var/lib/postgresql/data')).toBe('/var/lib/postgresql/data');
    expect(matchesDbMountPath('/var/lib/mysql/')).toBe('/var/lib/mysql');
    expect(matchesDbMountPath('/data/db/journal')).toBe('/data/db');
    expect(matchesDbMountPath('/var/lib/redis')).toBe('/var/lib/redis');
    expect(matchesDbMountPath('/var/lib/mysqlx')).toBeNull();
    expect(matchesDbMountPath('/cache')).toBeNull();
  });

  it('matches image names across registries, namespaces and tags', () => {
    expect(matchesDbImageName('postgres:16')).toBe('postgres');
    expect(matchesDbImageName('docker.io/library/mysql:8')).toBe('mysql');
    expect(matchesDbImageName('localhost:5000/mariadb')).toBe('mariadb');
    expect(matchesDbImageName('supabase/studio:latest')).toBe('supabase');
    expect(matchesDbImageName('bitnami/postgresql:16')).toBe('postgres');
    expect(matchesDbImageName('mongo@sha256:abc')).toBe('mongo');
    expect(matchesDbImageName('node:20')).toBeNull();
    expect(matchesDbImageName('redis.example.com/tools/curl:1')).toBeNull();
  });

  it('detects by mount destination, image name and volume name; none means no signal', () => {
    expect(
      detectDbSignal({ volumeName: 'x', mountDestinations: ['/data/db'], imageNames: [] }),
    ).toEqual({ source: 'mount_destination', match: '/data/db' });
    expect(
      detectDbSignal({ volumeName: 'x', mountDestinations: ['/store'], imageNames: ['redis:7'] }),
    ).toEqual({ source: 'image_name', match: 'redis' });
    expect(
      detectDbSignal({ volumeName: 'my_pgdata', mountDestinations: [], imageNames: [] }),
    ).toEqual({ source: 'volume_name', match: 'my_pgdata' });
    expect(
      detectDbSignal({
        volumeName: 'orphan_vol',
        mountDestinations: ['/cache'],
        imageNames: ['node:20'],
      }),
    ).toBeNull();
  });
});

describe('buildDockerItems', () => {
  it('marks a volume in use when a stopped container references it', () => {
    const { items } = buildDockerItems(snapshot());
    expect(find(items, 'volume', 'cachevol').inUse).toBe(true); // used by the exited app-web
    expect(find(items, 'volume', 'orphan_vol').inUse).toBe(false);
    expect(find(items, 'volume', 'cachevol').safety.removable).toBe(false);
  });

  it("marks an image in use when a container's ImageID matches, even without df counts", () => {
    const { items } = buildDockerItems(snapshot({ df: null }));
    expect(find(items, 'image', IMG.node).inUse).toBe(true);
    expect(find(items, 'image', IMG.alpine).inUse).toBe(false);
    expect(find(items, 'image', IMG.dangling).inUse).toBe(false);
  });

  it("yields inUse 'unknown' when inspect failed and df has no positive evidence", () => {
    const { items } = buildDockerItems(snapshot({ df: null, containerInspect: [] }));
    expect(find(items, 'image', IMG.alpine).inUse).toBe('unknown');
    expect(find(items, 'volume', 'orphan_vol').inUse).toBe('unknown');
    const unknown = find(items, 'volume', 'orphan_vol');
    expect(unknown.safety.removable).toBe(false);
    expect(unknown.safety.reasons).toContain('in_use_unknown');
  });

  it('keeps positive df evidence when inspect failed', () => {
    const { items } = buildDockerItems(snapshot({ containerInspect: [] }));
    expect(find(items, 'image', IMG.pg).inUse).toBe(true); // df Containers = 1
    expect(find(items, 'volume', 'pgdata').inUse).toBe(true); // df Links = 1
    expect(find(items, 'image', IMG.alpine).inUse).toBe('unknown');
  });

  it('keeps in-use database volumes blocked as in_use and records container mount destinations', () => {
    const { items } = buildDockerItems(snapshot());
    // In use outranks the database signal: a referenced volume is never removable.
    for (const name of ['pgdata', 'datavol', 'store']) {
      const volume = find(items, 'volume', name);
      expect(volume.inUse).toBe(true);
      expect(volume.safety).toMatchObject({ removable: false, reasons: ['in_use'] });
    }
    expect(find(items, 'volume', 'datavol').meta.mountDestinations).toEqual(['/data/db']);
    expect(find(items, 'volume', 'pgdata').meta.mountDestinations).toEqual([
      '/var/lib/postgresql/data',
    ]);
  });

  it('flags an unreferenced volume with no signal as Review, and name-only signals as database', () => {
    const { items } = buildDockerItems(snapshot());
    const orphan = find(items, 'volume', 'orphan_vol');
    expect(orphan.safety.verdict).toBe('Review');
    expect(orphan.safety.reasons).toEqual(['unreferenced_no_signal']);
    expect(orphan.safety.needsTypedConfirm).toBe(false);
    const named = find(items, 'volume', 'redis_cache');
    expect(named.safety.needsTypedConfirm).toBe(true);
    expect(named.safety.reasons).toContain('database_volume');
  });

  it('maps missing sizes to null and never sums image sizes', () => {
    const { items } = buildDockerItems(snapshot());
    expect(find(items, 'volume', 'redis_cache').sizeBytes).toBeNull();
    expect(find(items, 'image', IMG.dangling).sizeBytes).toBe(172_000_000); // unique N/A -> total
    const node = find(items, 'image', IMG.node);
    expect(node.sizeBytes).toBe(741_000_000); // unique, not the 1.1GB total
    expect(node.meta).toMatchObject({
      sizeBytes: 1_100_000_000,
      sharedSizeBytes: 358_600_000,
      uniqueSizeBytes: 741_000_000,
    });
  });

  it('returns null sizes and unknown sizes (not 0) when df -v failed', () => {
    const { items } = buildDockerItems(snapshot({ df: null }));
    expect(find(items, 'volume', 'pgdata').sizeBytes).toBeNull();
    expect(find(items, 'container', CTR.cache).sizeBytes).toBeNull();
    expect(find(items, 'image', IMG.node).sizeBytes).toBe(1_100_000_000); // image ls Size
  });

  it('labels lastUsed with its source', () => {
    const { items, lastUsed } = buildDockerItems(snapshot());
    const node = find(items, 'image', IMG.node);
    expect(lastUsed[node.itemId]).toEqual({
      at: '2026-11-22T08:30:00.5Z',
      source: 'container_finished_at',
    });
    const alpine = find(items, 'image', IMG.alpine);
    expect(lastUsed[alpine.itemId]).toEqual({
      at: '2026-11-05 10:00:31 -0800 PST',
      source: 'created_at',
    });
    expect(node.meta.lastUsedAt).toBe('2026-11-22T08:30:00.5Z');
  });

  it('builds meta that never contains Env, Labels or mount Source', () => {
    const { items } = buildDockerItems(snapshot());
    const serialized = JSON.stringify(items);
    for (const secret of [
      'hunter2',
      'Env',
      'Labels',
      'Source',
      'secret-project',
      '/var/lib/docker',
    ]) {
      expect(serialized).not.toContain(secret);
    }
    for (const item of items) expect(DockerMetaSchema.safeParse(item.meta).success).toBe(true);
    // The strict schema is what keeps them out: those keys are rejected outright.
    expect(DockerMetaSchema.safeParse({ Env: ['A=1'] }).success).toBe(false);
    expect(DockerMetaSchema.safeParse({ Labels: { a: 'b' } }).success).toBe(false);
    expect(DockerMetaSchema.safeParse({ Source: '/Users/x' }).success).toBe(false);
  });

  it('skips volumes whose name cannot be an item id and keeps every id valid', () => {
    const { items } = buildDockerItems(snapshot());
    expect(items.find((i) => i.dockerId === '-bad-name')).toBeUndefined();
    for (const item of items.filter(
      (i) => i.dockerKind === 'image' || i.dockerKind === 'container',
    )) {
      expect(item.dockerId).toMatch(DOCKER_ID_RE);
    }
  });

  it('adds both action items with the current reclaimable figures', () => {
    const { items } = buildDockerItems(snapshot());
    expect(find(items, 'action', 'builder-prune')).toMatchObject({
      itemId: 'dk:action:builder-prune',
      sizeBytes: 2_500_000_000,
    });
    expect(find(items, 'action', 'image-prune')).toMatchObject({
      itemId: 'dk:action:image-prune',
      sizeBytes: 21_670_000_000,
    });
    const none = buildDockerItems(
      snapshot({ reclaimable: { builderCacheBytes: null, imagesBytes: null } }),
    );
    expect(find(none.items, 'action', 'image-prune').sizeBytes).toBeNull();
  });

  it('treats a running container as in use and an exited one as not', () => {
    const { items } = buildDockerItems(snapshot());
    expect(find(items, 'container', CTR.db).inUse).toBe(true);
    expect(find(items, 'container', CTR.web).inUse).toBe(false);
  });
});

describe('dockerFingerprint', () => {
  it('joins id, CreatedAt, contextName and daemonId', () => {
    const fp = dockerFingerprint(
      { dockerKind: 'image', dockerId: IMG.pg, createdAt: 'c' },
      { contextName: 'desktop-linux', daemonId: 'd1' },
    );
    expect(fp).toBe(`dk|image|${IMG.pg}|c|desktop-linux|d1`);
    expect(
      dockerFingerprint(
        { dockerKind: 'image', dockerId: IMG.pg, createdAt: 'c' },
        { contextName: 'desktop-linux', daemonId: 'd2' },
      ),
    ).not.toBe(fp);
  });
});
