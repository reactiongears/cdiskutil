import type { WorktreeItem } from '@shared/contracts';
import { formatRelativeTime } from '@lib/format/format';
import { displayBadge, type WorktreeBadge } from '@lib/safety/display';
import type { SortState } from '../../components/table/sortable-header';

export type WorktreeFilter = 'all' | 'merged' | 'uncommitted' | 'unpushed' | 'stale';

export const FILTERS: readonly { id: WorktreeFilter; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'merged', label: 'Merged' },
  { id: 'uncommitted', label: 'Uncommitted' },
  { id: 'unpushed', label: 'Unpushed' },
  { id: 'stale', label: 'Stale' },
];

/** A row falls under the filter that matches its display badge; primaries show only under All. */
export function matchesFilter(item: WorktreeItem, filter: WorktreeFilter): boolean {
  return filter === 'all' || displayBadge(item.flags) === filter;
}

export function filterCounts(items: readonly WorktreeItem[]): Record<WorktreeFilter, number> {
  const counts: Record<WorktreeFilter, number> = {
    all: items.length,
    merged: 0,
    uncommitted: 0,
    unpushed: 0,
    stale: 0,
  };
  for (const item of items) {
    const badge = displayBadge(item.flags);
    if (badge !== null && badge !== 'primary') counts[badge] += 1;
  }
  return counts;
}

export type WorktreeSortKey = 'worktree' | 'lastTouched' | 'size';
export type WorktreeSort = SortState<WorktreeSortKey>;

export const DEFAULT_SORT: WorktreeSort = { key: 'size', direction: 'descending' };

export function detachedLabel(item: WorktreeItem): string {
  return item.branch ?? 'detached HEAD';
}

/** `repo · branch`, the label snapshotted into the cleanup queue. */
export function queueLabel(item: WorktreeItem): string {
  return `${item.repo} · ${detachedLabel(item)}`;
}

function compareWorktrees(a: WorktreeItem, b: WorktreeItem): number {
  return (
    a.repo.localeCompare(b.repo) ||
    detachedLabel(a).localeCompare(detachedLabel(b)) ||
    a.path.localeCompare(b.path)
  );
}

/** Sorted copy. Rows with no size yet go last in either direction. */
export function sortWorktrees(items: readonly WorktreeItem[], sort: WorktreeSort): WorktreeItem[] {
  const sign = sort.direction === 'ascending' ? 1 : -1;
  return [...items].sort((a, b) => {
    if (sort.key === 'size') {
      if (a.sizeBytes === null || b.sizeBytes === null) {
        if (a.sizeBytes === b.sizeBytes) return compareWorktrees(a, b);
        return a.sizeBytes === null ? 1 : -1;
      }
      return sign * (a.sizeBytes - b.sizeBytes) || compareWorktrees(a, b);
    }
    if (sort.key === 'lastTouched') {
      return sign * (a.lastTouched - b.lastTouched) || compareWorktrees(a, b);
    }
    return sign * compareWorktrees(a, b);
  });
}

export type BadgeKey = WorktreeBadge | 'none';

export interface BadgeText {
  key: BadgeKey;
  label: string;
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** The badge shown in the Git state column: displayBadge plus the counts that make it concrete. */
export function badgeText(item: WorktreeItem): BadgeText {
  const key = displayBadge(item.flags);
  switch (key) {
    case 'primary':
      return { key, label: 'Primary, never removed' };
    case 'uncommitted':
      return { key, label: `${plural(item.dirtyFileCount, 'file', 'files')} uncommitted` };
    case 'unpushed':
      return {
        key,
        label:
          item.flags.unpushed === 'unknown'
            ? 'Unpushed commits unknown'
            : `${plural(item.flags.unpushed, 'commit', 'commits')} unpushed`,
      };
    case 'merged':
      return { key, label: 'Merged' };
    case 'stale':
      return { key, label: 'Stale · not merged' };
    case null:
      break;
  }
  if (item.operationInProgress !== null) {
    return { key: 'none', label: `${item.operationInProgress.replace('_', '-')} in progress` };
  }
  if (item.flags.missing) return { key: 'none', label: 'Folder missing' };
  if (item.flags.detached) return { key: 'none', label: 'Detached HEAD' };
  return { key: 'none', label: 'Active' };
}

/** Second line of the Git state cell. Never a PR number or a behind count. */
export function stateFacts(item: WorktreeItem): string {
  if (item.flags.primary) return '';
  if (item.flags.missing) return 'Git record only';
  const parts: string[] = [];
  if (!item.flags.dirty) parts.push('Clean');
  parts.push(item.ahead === null ? 'No upstream' : `${item.ahead} ahead`);
  if (item.flags.locked) parts.push('Locked');
  return parts.join(' · ');
}

/** Detail panel line: "3 ahead · 41 behind upstream", or "no upstream". */
export function upstreamLine(item: WorktreeItem): string {
  if (item.ahead === null && item.behind === null) return 'no upstream';
  return `${item.ahead ?? 0} ahead · ${item.behind ?? 0} behind upstream`;
}

/** Git-derived stand-in for the summary when Claude has none to give. */
export function gitFacts(item: WorktreeItem, now: number): string {
  const parts = [
    detachedLabel(item),
    `last touched ${formatRelativeTime(item.lastTouched, now).toLowerCase()}`,
  ];
  if (item.flags.merged) parts.push('merged');
  if (item.flags.dirty) parts.push(`${plural(item.dirtyFileCount, 'file', 'files')} uncommitted`);
  if (typeof item.flags.unpushed === 'number' && item.flags.unpushed > 0) {
    parts.push(`${plural(item.flags.unpushed, 'commit', 'commits')} unpushed`);
  }
  return parts.join(' · ');
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** `Nov 15`, in the user's local time. */
export function shortDate(epochMs: number): string {
  const date = new Date(epochMs);
  return `${MONTHS[date.getMonth()] ?? ''} ${date.getDate()}`;
}

export function shortSha(sha: string): string {
  return sha.slice(0, 7);
}

/** Cache key shared by the table cell and the detail panel; a new HEAD is a new summary. */
export function summaryKey(item: WorktreeItem): string {
  return `summary:get:${item.itemId}:${item.headSha}`;
}
