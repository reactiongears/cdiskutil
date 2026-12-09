import { describe, expect, it } from 'vitest';
import type { DockerItem, ScanResult, WorktreeItem } from '@shared/contracts';
import { makeDockerId, makeWorktreeId } from '@shared/contracts';
import {
  buildHierarchy,
  DOCKER_ID,
  REMAINDER_NAME,
  ROOT_ID,
  WORKTREES_ID,
  type HierarchyNode,
} from '../build-hierarchy';
import { layoutSunburst } from '../layout-sunburst';

const SAFETY = {
  verdict: 'review',
  reasons: [],
  evaluatedAt: 0,
} as unknown as WorktreeItem['safety'];

function wt(
  path: string,
  repo: string,
  sizeBytes: number | null,
  breakdown: { path: string; sizeBytes: number }[] = [],
  branch: string | null = 'main',
): WorktreeItem {
  return {
    itemId: makeWorktreeId(path),
    path,
    repo,
    branch,
    headSha: 'abc',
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
    lastTouched: 0,
    lastTouchedSource: 'mtime',
    sizeBytes,
    breakdown,
    buildDirs: [],
    safety: SAFETY,
    ahead: null,
    behind: null,
  };
}

function dk(
  kind: 'image' | 'container' | 'volume',
  id: string,
  name: string,
  size: number | null,
): DockerItem {
  return {
    itemId: makeDockerId(kind, id),
    dockerKind: kind,
    dockerId: id,
    name,
    sizeBytes: size,
    inUse: false,
    createdAt: '',
    meta: {},
    safety: SAFETY as DockerItem['safety'],
  };
}

function scan(worktrees: WorktreeItem[], dockerItems: DockerItem[]): ScanResult {
  return {
    final: true,
    scannedAt: 0,
    worktrees,
    dockerItems,
    docker: { state: 'ok', contextName: null, daemonId: null, vmDiskBytes: null },
    deniedPaths: [],
  };
}

function find(node: HierarchyNode, id: string): HierarchyNode | undefined {
  if (node.id === id) return node;
  for (const c of node.children ?? []) {
    const hit = find(c, id);
    if (hit) return hit;
  }
  return undefined;
}

function ids(node: HierarchyNode): string[] {
  return [node.id, ...(node.children ?? []).flatMap(ids)];
}

const fixture = scan(
  [
    wt('/dev/app', '/dev/app', 1000, [
      { path: 'node_modules', sizeBytes: 600 },
      { path: 'node_modules/.cache', sizeBytes: 100 },
      { path: 'src', sizeBytes: 200 },
    ]),
    wt('/dev/app-feat', '/dev/app', 500, [], 'feat/x'),
    wt('/dev/lib', '/dev/lib', 300),
  ],
  [
    dk('image', 'a'.repeat(12), 'node:22', 2000),
    dk('volume', 'pgdata', 'pgdata', 800),
    dk('container', 'b'.repeat(12), 'web', 50),
  ],
);

describe('buildHierarchy', () => {
  const root = buildHierarchy(fixture);

  it('builds root -> Worktrees | Docker -> repos | categories', () => {
    expect(root.id).toBe(ROOT_ID);
    expect(root.children!.map((c) => c.id)).toEqual([WORKTREES_ID, DOCKER_ID]);
    const wts = find(root, WORKTREES_ID)!;
    expect(wts.name).toBe('Worktrees');
    expect(wts.children!.map((c) => c.name)).toEqual(['app', 'lib']);
    const docker = find(root, DOCKER_ID)!;
    expect(docker.children!.map((c) => c.name)).toEqual(['Images', 'Volumes', 'Containers']);
  });

  it('uses ItemIds as worktree and docker item ids and names worktrees by branch', () => {
    const feat = find(root, makeWorktreeId('/dev/app-feat'))!;
    expect(feat.name).toBe('feat/x');
    expect(feat.itemId).toBe(makeWorktreeId('/dev/app-feat'));
    const image = find(root, makeDockerId('image', 'a'.repeat(12)))!;
    expect(image.name).toBe('node:22');
  });

  it('nests breakdown folders with item-id-and-path ids', () => {
    const app = find(root, makeWorktreeId('/dev/app'))!;
    const nm = find(app, `${app.id}#node_modules`)!;
    expect(nm.sizeBytes).toBe(600);
    expect(nm.children!.map((c) => c.id)).toEqual([
      `${app.id}#node_modules/.cache`,
      `${nm.id}#~rest`,
    ]);
    expect(nm.children![1]!.name).toBe(REMAINDER_NAME);
    expect(nm.children![1]!.sizeBytes).toBe(500);
    expect(find(app, `${app.id}#src`)!.sizeBytes).toBe(200);
  });

  it('keeps every parent size equal to the sum of its children', () => {
    const check = (n: HierarchyNode): void => {
      if (!n.children || n.children.length === 0) return;
      expect(n.children.reduce((s, c) => s + c.sizeBytes, 0)).toBe(n.sizeBytes);
      n.children.forEach(check);
    };
    check(root);
    expect(root.sizeBytes).toBe(1000 + 500 + 300 + 2000 + 800 + 50);
    const app = find(root, makeWorktreeId('/dev/app'))!;
    expect(app.sizeBytes).toBe(1000);
    expect(app.children!.some((c) => c.name === REMAINDER_NAME && c.sizeBytes === 200)).toBe(true);
  });

  it('has unique, deterministic ids', () => {
    const all = ids(root);
    expect(new Set(all).size).toBe(all.length);
    expect(ids(buildHierarchy(structuredClone(fixture)))).toEqual(all);
  });

  it('drops null-size and zero-size items and empty categories', () => {
    const r = buildHierarchy(
      scan([wt('/dev/x', '/dev/x', null)], [dk('image', 'c'.repeat(12), 'img', null)]),
    );
    expect(r.children).toEqual([]);
    expect(r.sizeBytes).toBe(0);
  });

  it('counts only builder-prune as Build cache and ignores image-prune', () => {
    const action = (id: 'builder-prune' | 'image-prune', size: number): DockerItem => ({
      ...dk('image', 'd'.repeat(12), id, size),
      itemId: makeDockerId('action', id),
      dockerKind: 'action',
      dockerId: id,
    });
    const r = buildHierarchy(scan([], [action('builder-prune', 700), action('image-prune', 300)]));
    const docker = find(r, DOCKER_ID)!;
    expect(docker.children!.map((c) => c.name)).toEqual(['Build cache']);
    expect(docker.sizeBytes).toBe(700);
  });

  it('feeds layoutSunburst directly (assignable to SizeNode)', () => {
    const arcs = layoutSunburst(root, ROOT_ID, { minAngleDeg: 0, minFraction: 0 });
    expect(arcs[0]!.id).toBe(ROOT_ID);
    expect(arcs.find((a) => a.id === WORKTREES_ID)).toBeDefined();
    expect(Math.max(...arcs.map((a) => a.depth))).toBeLessThanOrEqual(5);
  });
});

describe('buildHierarchy with same-named repos', () => {
  const primary = (path: string, repo: string, size: number): WorktreeItem => {
    const item = wt(path, repo, size);
    return { ...item, flags: { ...item.flags, primary: true } };
  };
  const work = '/Users/me/work/api';
  const personal = '/Users/me/personal/api';
  const twins = [
    primary(work, 'api', 100),
    wt(`${work}/.claude/worktrees/feat-a`, 'api', 10),
    primary(personal, 'api', 200),
    wt(`${personal}/.claude/worktrees/feat-b`, 'api', 20),
  ];
  const repoNodes = (r: HierarchyNode): HierarchyNode[] => find(r, WORKTREES_ID)!.children!;

  it('keeps two repos that share a folder name apart, labelled by their parent folder', () => {
    const repos = repoNodes(buildHierarchy(scan(twins, [])));
    expect(repos.map((n) => n.name)).toEqual(['api (work)', 'api (personal)']);
    expect(repos.map((n) => n.sizeBytes)).toEqual([110, 220]);
    expect(repos.map((n) => n.children!.length)).toEqual([2, 2]);
    expect(new Set(repos.map((n) => n.id)).size).toBe(2);
  });

  it('keeps node ids stable across rebuilds of the same input', () => {
    const a = ids(buildHierarchy(scan(twins, [])));
    const b = ids(buildHierarchy(scan([...twins], [])));
    expect(b).toEqual(a);
  });

  it('puts a linked worktree outside the checkout with the repo in its own folder', () => {
    const linked = wt('/Users/me/work/api-hotfix', 'api', 5);
    const repos = repoNodes(buildHierarchy(scan([...twins, linked], [])));
    expect(repos[0]!.name).toBe('api (work)');
    expect(repos[0]!.sizeBytes).toBe(115);
    expect(repos[1]!.sizeBytes).toBe(220);
  });

  it('leaves a single repo name unqualified and with its plain id', () => {
    const repos = repoNodes(buildHierarchy(scan([twins[0]!, twins[1]!], [])));
    expect(repos.map((n) => [n.id, n.name])).toEqual([['repo:api', 'api']]);
  });
});
