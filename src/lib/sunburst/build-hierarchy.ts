/**
 * Turns a ScanResult into the size hierarchy the sunburst lays out:
 * root -> Worktrees | Docker -> repos | Images, Build cache, Volumes, Containers
 *      -> worktrees | docker items -> breakdown folders.
 * Every node gets a stable id derived from its ItemId and path. Sizes are consistent: a node
 * with children has sizeBytes equal to the sum of its children (a remainder leaf absorbs
 * bytes the breakdown does not list), so angular spans always add up.
 */
import type { DockerItem, ScanResult, SizeNode, WorktreeItem } from '@shared/contracts';

/** A SizeNode that may carry a stable id (and the ItemId it represents). */
export interface SunburstNode {
  id?: string;
  name: string;
  sizeBytes: number;
  itemId?: string;
  children?: SunburstNode[];
}

/** buildHierarchy output: a SizeNode where every node has an id. */
export interface HierarchyNode extends SizeNode {
  id: string;
  itemId?: string;
  children?: HierarchyNode[];
}

export const ROOT_ID = 'root';
export const WORKTREES_ID = 'cat:worktrees';
export const DOCKER_ID = 'cat:docker';
export const REMAINDER_NAME = 'other files';
export const REMAINDER_SUFFIX = '#~rest';

const DOCKER_CATEGORIES = [
  { id: 'dk-cat:images', name: 'Images' },
  { id: 'dk-cat:build-cache', name: 'Build cache' },
  { id: 'dk-cat:volumes', name: 'Volumes' },
  { id: 'dk-cat:containers', name: 'Containers' },
] as const;

function sumSizes(nodes: readonly { sizeBytes: number }[]): number {
  let total = 0;
  for (const n of nodes) total += n.sizeBytes;
  return total;
}

function baseName(path: string): string {
  const trimmed = path.replace(/\/+$/, '');
  const i = trimmed.lastIndexOf('/');
  return i < 0 ? trimmed : trimmed.slice(i + 1);
}

/** Node whose size is the sum of its children. */
function aggregate(id: string, name: string, children: HierarchyNode[]): HierarchyNode {
  return { id, name, sizeBytes: sumSizes(children), children };
}

/**
 * Nests flat breakdown entries (paths relative to the worktree root) under their nearest
 * ancestor entry. An entry's size includes its nested entries, so the difference becomes a
 * remainder leaf.
 */
function buildBreakdown(item: WorktreeItem): HierarchyNode[] {
  const entries = item.breakdown.filter((e) => e.sizeBytes > 0);
  const byPath = new Map<string, HierarchyNode>();
  const sorted = [...entries].sort((a, b) => a.path.length - b.path.length);
  const roots: HierarchyNode[] = [];

  for (const e of sorted) {
    const node: HierarchyNode = {
      id: `${item.itemId}#${e.path}`,
      name: baseName(e.path) || e.path,
      sizeBytes: e.sizeBytes,
    };
    byPath.set(e.path, node);
    let parent: HierarchyNode | undefined;
    let cursor = e.path;
    while (parent === undefined) {
      const slash = cursor.lastIndexOf('/');
      if (slash <= 0) break;
      cursor = cursor.slice(0, slash);
      parent = byPath.get(cursor);
    }
    if (parent === undefined) roots.push(node);
    else (parent.children ??= []).push(node);
  }

  // Bottom-up: reconcile each nested node with its children (remainder leaf or growth).
  const reconcile = (node: HierarchyNode): void => {
    const kids = node.children;
    if (kids === undefined) return;
    for (const k of kids) reconcile(k);
    const kidTotal = sumSizes(kids);
    if (node.sizeBytes > kidTotal) {
      kids.push({
        id: `${node.id}${REMAINDER_SUFFIX}`,
        name: REMAINDER_NAME,
        sizeBytes: node.sizeBytes - kidTotal,
      });
    } else {
      node.sizeBytes = kidTotal;
    }
  };
  for (const r of roots) reconcile(r);
  return roots;
}

function buildWorktree(item: WorktreeItem): HierarchyNode | null {
  const name = item.branch ?? baseName(item.path);
  const kids = buildBreakdown(item);
  const declared = item.sizeBytes ?? 0;
  const kidTotal = sumSizes(kids);
  const size = Math.max(declared, kidTotal);
  if (size <= 0) return null;
  const node: HierarchyNode = { id: item.itemId, itemId: item.itemId, name, sizeBytes: size };
  if (kids.length > 0) {
    node.children = kids;
    if (size > kidTotal) {
      kids.push({
        id: `${item.itemId}${REMAINDER_SUFFIX}`,
        name: REMAINDER_NAME,
        sizeBytes: size - kidTotal,
      });
    }
  }
  return node;
}

const WORKTREES_SEGMENT = '/.claude/worktrees/';

function trimSlashes(path: string): string {
  return path.replace(/\/+$/, '');
}

/** The checkout a worktree belongs to, when its path says so; null when it does not. */
function repoRootOf(item: WorktreeItem): string | null {
  const at = item.path.indexOf(WORKTREES_SEGMENT);
  if (at > 0) return item.path.slice(0, at);
  return item.flags.primary ? trimSlashes(item.path) : null;
}

function parentName(path: string): string {
  const trimmed = trimSlashes(path);
  return baseName(trimmed.slice(0, Math.max(trimmed.lastIndexOf('/'), 0)));
}

interface RepoGroup {
  id: string;
  name: string;
  /** Where the repo lives, when known: tells same-named repos apart. */
  qualifier: string;
  worktrees: HierarchyNode[];
}

/**
 * item.repo is only the folder name of the repo, so ~/work/api and ~/personal/api share it. When
 * worktrees under one name sit under more than one checkout, the group splits per checkout; a
 * worktree whose path does not say (a linked one elsewhere) joins the checkout in its own folder.
 * Single-checkout groups keep their plain `repo:<name>` id.
 */
function groupByRepo(items: readonly WorktreeItem[]): RepoGroup[] {
  const byName = new Map<string, { item: WorktreeItem; node: HierarchyNode }[]>();
  for (const item of items) {
    const node = buildWorktree(item);
    if (node === null) continue;
    const list = byName.get(item.repo);
    if (list === undefined) byName.set(item.repo, [{ item, node }]);
    else list.push({ item, node });
  }
  const groups: RepoGroup[] = [];
  for (const [repo, entries] of byName) {
    const name = baseName(repo) || repo;
    // A repo recorded as a path is already unique.
    const own = repo.includes('/') ? parentName(repo) : '';
    const roots = [
      ...new Set(entries.flatMap(({ item }) => repoRootOf(item) ?? []).filter((r) => r !== '')),
    ];
    if (roots.length <= 1) {
      groups.push({
        id: `repo:${repo}`,
        name,
        qualifier: own || (roots[0] === undefined ? '' : parentName(roots[0])),
        worktrees: entries.map((e) => e.node),
      });
      continue;
    }
    const split = new Map<string, HierarchyNode[]>(roots.map((root) => [root, []]));
    for (const { item, node } of entries) {
      const root =
        repoRootOf(item) ??
        roots.find((r) => parentName(r) === parentName(item.path)) ??
        (roots[0] as string);
      split.get(root)?.push(node);
    }
    for (const [root, worktrees] of split) {
      if (worktrees.length === 0) continue;
      groups.push({ id: `repo:${repo}@${root}`, name, qualifier: parentName(root), worktrees });
    }
  }
  return groups;
}

/** "api (work)" / "api (personal)": same-named repos get their parent folder appended. */
function labelsFor(groups: readonly RepoGroup[]): string[] {
  const counts = new Map<string, number>();
  for (const g of groups) counts.set(g.name, (counts.get(g.name) ?? 0) + 1);
  return groups.map((g) =>
    (counts.get(g.name) ?? 0) > 1 && g.qualifier !== '' ? `${g.name} (${g.qualifier})` : g.name,
  );
}

function buildWorktrees(items: readonly WorktreeItem[]): HierarchyNode | null {
  const groups = groupByRepo(items);
  const labels = labelsFor(groups);
  const repoNodes = groups.map((g, i) => aggregate(g.id, labels[i] ?? g.name, g.worktrees));
  return repoNodes.length === 0 ? null : aggregate(WORKTREES_ID, 'Worktrees', repoNodes);
}

function dockerCategoryId(item: DockerItem): string | null {
  switch (item.dockerKind) {
    case 'image':
      return 'dk-cat:images';
    case 'volume':
      return 'dk-cat:volumes';
    case 'container':
      return 'dk-cat:containers';
    case 'action':
      // image-prune is a view over Images; counting it would double count.
      return item.dockerId === 'builder-prune' ? 'dk-cat:build-cache' : null;
  }
}

function buildDocker(items: readonly DockerItem[]): HierarchyNode | null {
  const buckets = new Map<string, HierarchyNode[]>();
  for (const item of items) {
    const catId = dockerCategoryId(item);
    const size = item.sizeBytes ?? 0;
    if (catId === null || size <= 0) continue;
    const node: HierarchyNode = {
      id: item.itemId,
      itemId: item.itemId,
      name: item.name,
      sizeBytes: size,
    };
    const list = buckets.get(catId);
    if (list === undefined) buckets.set(catId, [node]);
    else list.push(node);
  }
  const cats: HierarchyNode[] = [];
  for (const cat of DOCKER_CATEGORIES) {
    const list = buckets.get(cat.id);
    if (list !== undefined) cats.push(aggregate(cat.id, cat.name, list));
  }
  return cats.length === 0 ? null : aggregate(DOCKER_ID, 'Docker', cats);
}

export function buildHierarchy(scan: ScanResult): HierarchyNode {
  const top: HierarchyNode[] = [];
  const worktrees = buildWorktrees(scan.worktrees);
  if (worktrees !== null) top.push(worktrees);
  const docker = buildDocker(scan.dockerItems);
  if (docker !== null) top.push(docker);
  return aggregate(ROOT_ID, 'Disk usage', top);
}
