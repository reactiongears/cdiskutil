import type { DockerInfo, DockerItem } from '@shared/contracts';
import { formatBytes, formatRelativeTime } from '@lib/format/format';
import type { SortState } from '../../components/table/sortable-header';

export type DockerSortKey = 'name' | 'activity' | 'state' | 'size';
export type DockerSort = SortState<DockerSortKey>;

export const DEFAULT_SORT: DockerSort = { key: 'size', direction: 'descending' };

/** New columns sort size largest-first and everything else A to Z / oldest-first. */
export function firstDirection(key: DockerSortKey): DockerSort['direction'] {
  return key === 'size' ? 'descending' : 'ascending';
}

export interface DockerGroups {
  volumes: readonly DockerItem[];
  images: readonly DockerItem[];
  containers: readonly DockerItem[];
  /** `dk:action:builder-prune` then `dk:action:image-prune`, whichever the scan reported. */
  actions: readonly DockerItem[];
  builderPrune: DockerItem | null;
  imagePrune: DockerItem | null;
}

export function groupDockerItems(items: readonly DockerItem[]): DockerGroups {
  const builderPrune = items.find(
    (i) => i.dockerKind === 'action' && i.dockerId === 'builder-prune',
  );
  const imagePrune = items.find((i) => i.dockerKind === 'action' && i.dockerId === 'image-prune');
  return {
    volumes: items.filter((i) => i.dockerKind === 'volume'),
    images: items.filter((i) => i.dockerKind === 'image'),
    containers: items.filter((i) => i.dockerKind === 'container'),
    actions: [builderPrune, imagePrune].filter((i): i is DockerItem => i !== undefined),
    builderPrune: builderPrune ?? null,
    imagePrune: imagePrune ?? null,
  };
}

/**
 * `docker system df -v` failed: every size it supplies (images, volumes, build cache) is
 * unknown. Containers are left out because their sizes come from a different command.
 */
export function sizesUnavailable(groups: DockerGroups): boolean {
  const sized = [...groups.images, ...groups.volumes, ...groups.actions];
  return sized.length > 0 && sized.every((item) => item.sizeBytes === null);
}

/** Sum of the known sizes; null when the list is not empty and none of them is known. */
export function sumBytes(items: readonly DockerItem[]): number | null {
  if (items.length === 0) return 0;
  let total = 0;
  let known = false;
  for (const item of items) {
    if (item.sizeBytes === null) continue;
    known = true;
    total += item.sizeBytes;
  }
  return known ? total : null;
}

export interface DockerTile {
  id: 'images' | 'cache' | 'volumes' | 'containers';
  label: string;
  value: string;
  detail: string;
  tone: 'info' | 'database';
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

export function buildTiles(groups: DockerGroups, unavailable: boolean): DockerTile[] {
  const unusedImages = groups.images.filter((i) => i.inUse === false);
  const databases = groups.volumes.filter((v) => v.safety.tile === 'database').length;
  const stopped = groups.containers.filter((c) => c.meta.state !== 'running').length;
  return [
    {
      id: 'images',
      label: 'Images',
      value: formatBytes(sumBytes(groups.images)),
      detail: unavailable
        ? plural(groups.images.length, 'image', 'images')
        : `${formatBytes(sumBytes(unusedImages))} unused`,
      tone: 'info',
    },
    {
      id: 'cache',
      label: 'Build cache',
      value: formatBytes(groups.builderPrune?.sizeBytes ?? null),
      detail: groups.builderPrune ? 'Reclaimable now' : 'Not reported',
      tone: 'info',
    },
    {
      id: 'volumes',
      label: 'Volumes',
      value: formatBytes(sumBytes(groups.volumes)),
      detail:
        databases === 0
          ? plural(groups.volumes.length, 'volume', 'volumes')
          : `${databases} ${databases === 1 ? 'looks like a database' : 'look like databases'}`,
      tone: databases === 0 ? 'info' : 'database',
    },
    {
      id: 'containers',
      label: 'Containers',
      value: formatBytes(sumBytes(groups.containers)),
      detail: `${stopped} stopped`,
      tone: 'info',
    },
  ];
}

/** Everything Docker holds, without counting the dangling-image prune a second time. */
export function totalBytes(groups: DockerGroups): number {
  return (
    (sumBytes(groups.images) ?? 0) +
    (sumBytes(groups.volumes) ?? 0) +
    (sumBytes(groups.containers) ?? 0) +
    (groups.builderPrune?.sizeBytes ?? 0)
  );
}

export function shortId(dockerId: string): string {
  return dockerId.slice(0, 12);
}

/** Dangling images have no useful name, so their short id stands in. */
export function displayName(item: DockerItem): string {
  if (item.dockerKind === 'image' && item.meta.dangling === true) {
    return `dangling image ${shortId(item.dockerId)}`;
  }
  return item.name;
}

/** Label snapshotted into the cleanup queue. */
export function queueLabel(item: DockerItem): string {
  return displayName(item);
}

export function reasonId(item: DockerItem): string {
  return `dk-reason-${item.itemId}`;
}

export interface Activity {
  /** `34 days ago`, or an em dash when Docker gave no date. */
  age: string;
  /** Where the date comes from: Docker has no last-write timestamp. */
  source: string;
}

function activityMs(item: DockerItem): { ms: number; source: string } | null {
  const candidates: [string | undefined, string][] = [
    [item.meta.lastUsedAt, 'from last container use'],
    [item.createdAt, 'from created date'],
  ];
  for (const [text, source] of candidates) {
    if (!text) continue;
    const ms = Date.parse(text);
    if (Number.isFinite(ms)) return { ms, source };
  }
  return null;
}

export function activity(item: DockerItem, now: number): Activity {
  const found = activityMs(item);
  if (!found) return { age: '—', source: 'no date from Docker' };
  return { age: formatRelativeTime(found.ms, now), source: found.source };
}

export function usedBy(item: DockerItem): string {
  const names = item.meta.referencedByContainers ?? [];
  if (names.length > 0) return names.join(', ');
  const count = item.meta.containerCount ?? 0;
  if (count > 0) return plural(count, 'container', 'containers');
  if (item.inUse === 'unknown') return 'Unknown';
  return item.inUse ? 'A container' : 'No container';
}

/** The verdict word, or what blocks the row when it cannot be removed. */
export function verdictLabel(item: DockerItem): string {
  const { safety } = item;
  if (safety.removable) return safety.verdict;
  switch (safety.tile) {
    case 'in_use':
      return 'In use';
    case 'active':
      return 'Running';
    case 'unknown':
      return 'Unknown';
    default:
      return safety.verdict;
  }
}

export function stateLabel(item: DockerItem): string {
  const state = item.meta.state;
  if (!state) return 'Unknown';
  return `${state.charAt(0).toUpperCase()}${state.slice(1)}`;
}

function compareDocker(a: DockerItem, b: DockerItem): number {
  return a.name.localeCompare(b.name) || a.dockerId.localeCompare(b.dockerId);
}

/** Sorted copy. Rows with no size or no date go last in either direction. */
export function sortDocker(items: readonly DockerItem[], sort: DockerSort): DockerItem[] {
  const sign = sort.direction === 'ascending' ? 1 : -1;
  const byNumber = (x: number | null, y: number | null, a: DockerItem, b: DockerItem): number => {
    if (x === null || y === null) {
      if (x === y) return compareDocker(a, b);
      return x === null ? 1 : -1;
    }
    return sign * (x - y) || compareDocker(a, b);
  };
  return [...items].sort((a, b) => {
    switch (sort.key) {
      case 'size':
        return byNumber(a.sizeBytes, b.sizeBytes, a, b);
      case 'activity':
        return byNumber(activityMs(a)?.ms ?? null, activityMs(b)?.ms ?? null, a, b);
      case 'state':
        return sign * stateLabel(a).localeCompare(stateLabel(b)) || compareDocker(a, b);
      case 'name':
        return sign * compareDocker(a, b);
    }
  });
}

type DockerBannerState = Exclude<DockerInfo['state'], 'ok'>;

export const DOCKER_BANNERS: Record<DockerBannerState, { title: string; description: string }> = {
  not_installed: {
    title: "Docker isn't installed",
    description:
      'Install Docker Desktop, OrbStack or Colima to see images, containers and volumes here. Worktree features work without it.',
  },
  not_running: {
    title: "Docker isn't running",
    description:
      'Start Docker Desktop (or your Docker engine), then rescan. Worktree features are unaffected.',
  },
  timed_out: {
    title: "Docker didn't respond in time",
    description:
      'Docker may be starting up or busy. Give it a moment and rescan. Worktree features are unaffected.',
  },
  unsupported_context: {
    title: "This Docker context isn't supported",
    description:
      'cdiskutil only cleans a Docker engine running on this Mac. Switch to a local context in Docker, then rescan. Worktree features are unaffected.',
  },
};

/** Cache key shared by the detail panel; a rebuilt item (new CreatedAt) is a new summary. */
export function summaryKey(item: DockerItem): string {
  return `summary:get:${item.itemId}:${item.dockerId}@${item.createdAt}`;
}
