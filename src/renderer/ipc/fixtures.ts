// Mockup-like scan data for the fake IPC client and renderer tests. Every item carries the
// result of evaluateSafety (never a hand-written verdict), so fixtures cannot disagree with the
// policy. Builders return fresh objects on every call; nothing here is shared mutable state.
import {
  BUILD_DIR_NAMES,
  makeDockerId,
  makeWorktreeId,
  type BreakdownEntry,
  type BuildDirEntry,
  type DockerInfo,
  type DockerItem,
  type DockerItemKind,
  type DockerMeta,
  type FreshStatus,
  type LastTouchedSource,
  type OperationInProgress,
  type ScanResult,
  type SizeNode,
  type WorktreeFlags,
  type WorktreeItem,
} from '@shared/contracts';
import { evaluateSafety } from '@lib/safety/evaluate-safety';

const MB = 1_000_000;
const GB = 1_000_000_000;
const gb = (value: number): number => Math.round(value * GB);
const DAY_MS = 24 * 60 * 60 * 1000;
const BASE = '/Users/mike/Documents/_dev';

/** Instant the fixtures were "scanned" at; lastTouched values are relative to it. */
export const FIXTURE_SCANNED_AT = Date.UTC(2026, 11, 9, 15, 0, 0);

export interface FixtureData {
  worktrees: WorktreeItem[];
  dockerItems: DockerItem[];
  /** Size trees keyed by worktree itemId; worktrees without a size have none. */
  trees: Record<string, SizeNode>;
}

// ---------------------------------------------------------------------------------------------
// Size trees
// ---------------------------------------------------------------------------------------------

type Spec = readonly [name: string, weight: number, children?: readonly Spec[]];
type Profile = 'app' | 'tool' | 'lean';

function tiny(prefix: string, count: number, totalWeight: number): Spec[] {
  return Array.from({ length: count }, (_, i): Spec => [
    `${prefix}${String(i + 1).padStart(2, '0')}`,
    totalWeight / count,
  ]);
}

const PROFILES: Record<Profile, readonly Spec[]> = {
  app: [
    [
      'node_modules',
      55,
      [
        [
          '.pnpm',
          85,
          [
            [
              'next@15.1.4',
              30,
              [
                [
                  'node_modules',
                  100,
                  [
                    [
                      'next',
                      100,
                      [
                        [
                          'dist',
                          100,
                          [
                            [
                              'server',
                              55,
                              [
                                ['lib', 60],
                                ['app-render', 25],
                                ['web', 15],
                              ],
                            ],
                            [
                              'compiled',
                              35,
                              [
                                ['webpack', 70],
                                ['babel', 30],
                              ],
                            ],
                            ['client', 10],
                          ],
                        ],
                      ],
                    ],
                  ],
                ],
              ],
            ],
            ['@swc+core-darwin-arm64@1.10.1', 18],
            ['typescript@5.7.2', 14],
            ['react-dom@19.0.0', 6],
            ['esbuild@0.24.2', 5],
            ['@types+node@22.10.2', 3],
            // 60 tiny packages under one parent: forces the sunburst "smaller objects…" merge.
            ...tiny('pkg-', 60, 4),
          ],
        ],
        [
          '.cache',
          15,
          [
            ['babel-loader', 60],
            ['terser', 40],
          ],
        ],
      ],
    ],
    [
      '.next',
      18,
      [
        [
          'cache',
          70,
          [
            ['webpack', 80],
            ['swc', 20],
          ],
        ],
        [
          'server',
          30,
          [
            ['app', 70],
            ['chunks', 30],
          ],
        ],
      ],
    ],
    [
      '.git',
      14,
      [
        [
          'objects',
          90,
          [
            ['pack', 95],
            ['info', 5],
          ],
        ],
        ['refs', 10],
      ],
    ],
    [
      'src',
      2,
      [
        ['app', 60],
        ['components', 40],
      ],
    ],
    ['public', 6],
    ['docs', 3],
  ],
  tool: [
    [
      'node_modules',
      48,
      [
        [
          '.pnpm',
          90,
          [
            ['vitest@2.1.8', 24],
            ['@anthropic-ai+sdk@0.33.1', 20],
            ['playwright-core@1.49.1', 30],
            ['typescript@5.7.2', 18],
            ['zod@3.24.1', 8],
          ],
        ],
        ['.vite', 10],
      ],
    ],
    [
      'dist',
      12,
      [
        [
          'assets',
          80,
          [
            ['index.js', 70],
            ['vendor.js', 30],
          ],
        ],
        ['index.html', 20],
      ],
    ],
    [
      'coverage',
      9,
      [
        [
          'lcov-report',
          85,
          [
            ['src', 60],
            ['base.css', 40],
          ],
        ],
        ['lcov.info', 15],
      ],
    ],
    [
      '.git',
      22,
      [
        [
          'objects',
          92,
          [
            ['pack', 90],
            ['info', 10],
          ],
        ],
        ['refs', 8],
      ],
    ],
    [
      'src',
      6,
      [
        ['lib', 55],
        ['main', 45],
      ],
    ],
    ['data', 3],
  ],
  lean: [
    [
      '.git',
      70,
      [
        [
          'objects',
          90,
          [
            ['pack', 96],
            ['info', 4],
          ],
        ],
        ['refs', 10],
      ],
    ],
    [
      'src',
      20,
      [
        [
          'renderer',
          60,
          [
            ['ipc', 50],
            ['views', 50],
          ],
        ],
        ['main', 40],
      ],
    ],
    ['docs', 10],
  ],
};

function buildNode(spec: Spec, budget: number): SizeNode {
  const [name, , children] = spec;
  if (!children || children.length === 0) {
    return { name, sizeBytes: Math.max(1, Math.floor(budget)) };
  }
  const weightSum = children.reduce((sum, child) => sum + child[1], 0);
  const nodes = children
    .map((child) => buildNode(child, (budget * child[1]) / weightSum))
    .sort((a, b) => b.sizeBytes - a.sizeBytes);
  return { name, sizeBytes: nodes.reduce((sum, n) => sum + n.sizeBytes, 0), children: nodes };
}

function buildTree(name: string, profile: Profile, totalBytes: number): SizeNode {
  return buildNode([name, 1, PROFILES[profile]], totalBytes);
}

function isBuildDirName(value: string): value is (typeof BUILD_DIR_NAMES)[number] {
  return (BUILD_DIR_NAMES as readonly string[]).includes(value);
}

/** The scan contract allows 20 breakdown entries today (a later change raises it to 400). */
const BREAKDOWN_MAX_ENTRIES = 20;
const BREAKDOWN_MAX_DEPTH = 8;

/**
 * The size tree as flat, relative-path entries up to 8 levels deep: the biggest entries, so every
 * kept entry's parent is kept too (a parent is never smaller than its child).
 */
function breakdownOf(tree: SizeNode): BreakdownEntry[] {
  const all: (BreakdownEntry & { depth: number })[] = [];
  const visit = (node: SizeNode, prefix: string, depth: number): void => {
    for (const child of node.children ?? []) {
      const path = prefix === '' ? child.name : `${prefix}/${child.name}`;
      all.push({ path, sizeBytes: child.sizeBytes, depth });
      if (depth < BREAKDOWN_MAX_DEPTH) visit(child, path, depth + 1);
    }
  };
  visit(tree, '', 1);
  all.sort((x, y) => y.sizeBytes - x.sizeBytes || x.depth - y.depth);
  return all.slice(0, BREAKDOWN_MAX_ENTRIES).map(({ path, sizeBytes }) => ({ path, sizeBytes }));
}

function buildDirsOf(tree: SizeNode): BuildDirEntry[] {
  const dirs: BuildDirEntry[] = [];
  for (const child of tree.children ?? []) {
    if (isBuildDirName(child.name)) {
      dirs.push({ name: child.name, path: child.name, sizeBytes: child.sizeBytes });
    }
  }
  return dirs;
}

/** Groups `nodes` under synthetic parents until no node has more than 200 children. */
function nestUnderLimit(nodes: SizeNode[], label: string): SizeNode[] {
  const LIMIT = 200;
  let level = nodes;
  let depth = 0;
  while (level.length > LIMIT) {
    const groups: SizeNode[] = [];
    for (let i = 0; i < level.length; i += LIMIT) {
      const chunk = level.slice(i, i + LIMIT);
      groups.push({
        name: `${label}-${depth}-${groups.length + 1}`,
        sizeBytes: chunk.reduce((sum, n) => sum + n.sizeBytes, 0),
        children: chunk,
      });
    }
    level = groups;
    depth += 1;
  }
  return level;
}

// ---------------------------------------------------------------------------------------------
// Worktrees
// ---------------------------------------------------------------------------------------------

interface WorktreeSpec {
  repo: string;
  path: string;
  branch: string | null;
  head: string;
  profile: Profile | null;
  /** null: size not known (missing directory). */
  totalBytes: number | null;
  flags?: Partial<WorktreeFlags>;
  dirtyFiles?: number;
  op?: OperationInProgress;
  idleDays: number;
  source?: LastTouchedSource;
  ahead?: number | null;
  behind?: number | null;
}

const NO_FLAGS: WorktreeFlags = {
  primary: false,
  merged: false,
  dirty: false,
  unpushed: 0,
  detached: false,
  locked: false,
  prunable: false,
  missing: false,
  stale: false,
};

/** The status evaluateSafety needs, derived from what the scan recorded on the item. */
export function freshStatusFor(item: WorktreeItem | DockerItem): FreshStatus {
  if ('flags' in item) {
    return {
      kind: 'worktree',
      ...item.flags,
      operationInProgress: item.operationInProgress !== null,
      volumeMounted: true,
    };
  }
  return {
    kind: 'docker',
    dockerKind: item.dockerKind,
    inUse: item.inUse,
    databaseSignal:
      item.safety.reasons.includes('database_volume') ||
      item.safety.reasons.includes('database_image'),
    daemonOk: true,
  };
}

function worktree(
  spec: WorktreeSpec,
  scannedAt: number,
): { item: WorktreeItem; tree: SizeNode | null } {
  const flags: WorktreeFlags = { ...NO_FLAGS, ...spec.flags };
  const tree =
    spec.profile !== null && spec.totalBytes !== null
      ? buildTree(spec.path.split('/').pop() ?? spec.repo, spec.profile, spec.totalBytes)
      : null;
  const draft: Omit<WorktreeItem, 'safety'> = {
    itemId: makeWorktreeId(spec.path),
    path: spec.path,
    repo: spec.repo,
    branch: spec.branch,
    headSha: spec.head,
    flags,
    dirtyFileCount: spec.dirtyFiles ?? 0,
    operationInProgress: spec.op ?? null,
    lastTouched: scannedAt - Math.round(spec.idleDays * DAY_MS),
    lastTouchedSource: spec.source ?? 'head_commit',
    sizeBytes: tree ? tree.sizeBytes : spec.totalBytes,
    breakdown: tree ? breakdownOf(tree) : [],
    buildDirs: tree ? buildDirsOf(tree) : [],
    ahead: spec.ahead ?? null,
    behind: spec.behind ?? null,
  };
  const safety = evaluateSafety(draft, freshStatusFor({ ...draft, safety: EMPTY_SAFETY }));
  return { item: { ...draft, safety }, tree };
}

// Placeholder used only to feed freshStatusFor before the real evaluation exists.
const EMPTY_SAFETY: WorktreeItem['safety'] = {
  removable: false,
  needsOverride: false,
  needsTypedConfirm: false,
  verdict: 'Keep',
  tile: 'unknown',
  reasons: [],
};

const WORKTREE_SPECS: readonly WorktreeSpec[] = [
  {
    repo: 'signjive',
    path: `${BASE}/signjive`,
    branch: 'main',
    head: 'a41c9e07d3b25f6e8c10b94a7d2e3f5a60918b7c',
    profile: 'app',
    totalBytes: gb(41.2),
    flags: { primary: true },
    idleDays: 0.2,
    ahead: 0,
    behind: 3,
  },
  {
    // dirty
    repo: 'signjive',
    path: `${BASE}/signjive/.claude/worktrees/fix-auth-redirect`,
    branch: 'signjive/fix-auth-redirect',
    head: '7be3d19a52c04f8e91a6d03b7c25e48f1a0d9c63',
    profile: 'app',
    totalBytes: gb(6.4),
    flags: { dirty: true },
    dirtyFiles: 7,
    idleDays: 3,
    source: 'index_mtime',
    ahead: 0,
    behind: 12,
  },
  {
    // merged
    repo: 'signjive',
    path: `${BASE}/signjive/.claude/worktrees/feat-pdf-export`,
    branch: 'signjive/feat-pdf-export',
    head: '0c9f2e41b8a76d35e1f40a92c7b3d58e6f1a2047',
    profile: 'app',
    totalBytes: gb(18.4),
    flags: { merged: true },
    idleDays: 23,
    ahead: 0,
    behind: 41,
  },
  {
    // squash-merged: git still sees commits ahead, the merge was detected through the PR.
    repo: 'signjive',
    path: `${BASE}/signjive/.claude/worktrees/hotfix-1198-squash`,
    branch: 'signjive/hotfix-1198',
    head: 'd5a80c17e24b93f6a1085c3e7d49b2f60e1a8c35',
    profile: 'app',
    totalBytes: gb(9.4),
    flags: { merged: true, stale: true },
    idleDays: 31,
    ahead: 3,
    behind: 58,
  },
  {
    repo: 'foundana',
    path: `${BASE}/foundana`,
    branch: 'main',
    head: '3e71b9d04a25c8f1e60b7d92a4c35f08e1d6b27a',
    profile: 'app',
    totalBytes: gb(33.8),
    flags: { primary: true },
    idleDays: 0.5,
    ahead: 0,
    behind: 0,
  },
  {
    // unpushed
    repo: 'foundana',
    path: `${BASE}/foundana/.claude/worktrees/slice-04-billing`,
    branch: 'foundana/slice-04-billing',
    head: '91c4e7a02d58b3f6e1a09c74d2b5683f0a1e7d49',
    profile: 'app',
    totalBytes: gb(22.8),
    flags: { unpushed: 3 },
    idleDays: 5,
    ahead: 3,
    behind: 0,
  },
  {
    // stale
    repo: 'foundana',
    path: `${BASE}/foundana/.claude/worktrees/rag-eval`,
    branch: 'foundana/rag-eval',
    head: 'f2085d3a91e7c46b0d1a58e3c79b2f4061d8a35e',
    profile: 'tool',
    totalBytes: gb(11.3),
    flags: { stale: true },
    idleDays: 62,
    ahead: 0,
    behind: 97,
  },
  {
    repo: 'jema-move',
    path: `${BASE}/jema-move`,
    branch: 'main',
    head: '5b6d1f83a02e9c47d18b3a50e7f24c961d0a8e72',
    profile: 'app',
    totalBytes: gb(27.4),
    flags: { primary: true },
    idleDays: 1,
    ahead: 0,
    behind: 1,
  },
  {
    // merged, path contains a space
    repo: 'jema-move',
    path: `${BASE}/jema-move/.claude/worktrees/city fresno`,
    branch: 'jema-move/city-fresno',
    head: 'ae3c70d915b248f6e1a07c93d5b284e0f1a6d379',
    profile: 'app',
    totalBytes: gb(14.0),
    flags: { merged: true },
    idleDays: 19,
    ahead: 0,
    behind: 22,
  },
  {
    // missing on disk (volume present, directory gone)
    repo: 'jema-move',
    path: `${BASE}/jema-move/.claude/worktrees/city-reno`,
    branch: 'jema-move/city-reno',
    head: '68d2a4f10c93e5b7a1d08e3c52f94b6071a3d85c',
    profile: null,
    totalBytes: null,
    flags: { missing: true, prunable: true },
    idleDays: 90,
    ahead: null,
    behind: null,
  },
  {
    repo: 'cdiskutil',
    path: `${BASE}/cdiskutil`,
    branch: 'main',
    head: 'c0a95e2d71f386b4a1e07d93c5b28f604e1a7d3b',
    profile: 'tool',
    totalBytes: gb(4.6),
    flags: { primary: true },
    idleDays: 0.1,
    ahead: 0,
    behind: 0,
  },
  {
    // active: touched minutes ago, no upstream configured
    repo: 'cdiskutil',
    path: `${BASE}/cdiskutil/.claude/worktrees/feat-cdu-v1`,
    branch: 'feat/cdu-v1',
    head: '17e9b3c05a28d4f6e1a07c93b5d284f06e1a3d79',
    profile: 'tool',
    totalBytes: gb(1.4),
    idleDays: 0.01,
    source: 'mtime',
    ahead: null,
    behind: null,
  },
  {
    repo: 'rag-lab',
    path: `${BASE}/rag-lab`,
    branch: 'main',
    head: '4d82a6e1f093c57b0a1d68e3c92f4b7051a8d36e',
    profile: 'lean',
    totalBytes: gb(15.2),
    flags: { primary: true },
    idleDays: 8,
    ahead: 0,
    behind: 4,
  },
  {
    // rebase in progress
    repo: 'rag-lab',
    path: `${BASE}/rag-lab/.claude/worktrees/exp-bm25`,
    branch: 'rag-lab/exp-bm25',
    head: 'b7c14e90a2d385f6e1a07d93c5b248f06e1a9d37',
    profile: 'lean',
    totalBytes: gb(12.9),
    op: 'rebase',
    idleDays: 9,
    ahead: 5,
    behind: 4,
  },
  {
    // detached HEAD, stale
    repo: 'rag-lab',
    path: `${BASE}/rag-lab/.claude/worktrees/spike-rerank`,
    branch: null,
    head: '29f8d3a7c0e415b6a1d08e93c7b254f061a8d3e5',
    profile: 'lean',
    totalBytes: gb(3.1),
    flags: { detached: true, stale: true },
    idleDays: 40,
    ahead: null,
    behind: null,
  },
];

// ---------------------------------------------------------------------------------------------
// Docker
// ---------------------------------------------------------------------------------------------

interface DockerSpec {
  kind: DockerItemKind;
  dockerId: string;
  name: string;
  sizeBytes: number | null;
  inUse: boolean | 'unknown';
  createdAt: string;
  meta: DockerMeta;
  databaseSignal?: boolean;
}

function dockerItem(spec: DockerSpec): DockerItem {
  const draft: Omit<DockerItem, 'safety'> = {
    itemId: makeDockerId(spec.kind, spec.dockerId),
    dockerKind: spec.kind,
    dockerId: spec.dockerId,
    name: spec.name,
    sizeBytes: spec.sizeBytes,
    inUse: spec.inUse,
    createdAt: spec.createdAt,
    meta: spec.meta,
  };
  const safety = evaluateSafety(draft, {
    kind: 'docker',
    dockerKind: spec.kind,
    inUse: spec.inUse,
    databaseSignal: spec.databaseSignal === true,
    daemonOk: true,
  });
  return { ...draft, safety };
}

const DOCKER_SPECS: readonly DockerSpec[] = [
  // Images: two dangling, four tagged (two in use).
  {
    kind: 'image',
    dockerId: '3f9a1c0b7d2e',
    name: '<none>:<none>',
    sizeBytes: gb(1.2),
    inUse: false,
    createdAt: '2026-09-14T10:22:41Z',
    meta: { dangling: true, repoTags: [], sizeBytes: gb(1.2), refCount: 0, containerCount: 0 },
  },
  {
    kind: 'image',
    dockerId: '9be04d71c6a8',
    name: '<none>:<none>',
    sizeBytes: gb(2.3),
    inUse: false,
    createdAt: '2026-10-02T17:05:12Z',
    meta: { dangling: true, repoTags: [], sizeBytes: gb(2.3), refCount: 0, containerCount: 0 },
  },
  {
    kind: 'image',
    dockerId: '5d2c7e8f1a09',
    name: 'signjive-web:latest',
    sizeBytes: gb(1.9),
    inUse: true,
    createdAt: '2026-11-28T09:41:03Z',
    meta: {
      dangling: false,
      repoTags: ['signjive-web:latest'],
      imageName: 'signjive-web',
      sizeBytes: gb(1.9),
      uniqueSizeBytes: gb(0.6),
      sharedSizeBytes: gb(1.3),
      refCount: 1,
      containerCount: 1,
      referencedByContainers: ['signjive-web-1'],
    },
  },
  {
    kind: 'image',
    dockerId: 'c7a1e3b5d902',
    name: 'supabase/postgres:15.8.1.060',
    sizeBytes: gb(3.1),
    inUse: true,
    createdAt: '2026-08-19T12:00:00Z',
    meta: {
      dangling: false,
      repoTags: ['supabase/postgres:15.8.1.060'],
      imageName: 'supabase/postgres',
      sizeBytes: gb(3.1),
      refCount: 1,
      containerCount: 1,
      referencedByContainers: ['supabase_db_signjive'],
    },
  },
  {
    kind: 'image',
    dockerId: '12ab34cd56ef',
    name: 'node:22-alpine',
    sizeBytes: 180 * MB,
    inUse: false,
    createdAt: '2026-07-03T06:30:00Z',
    meta: {
      dangling: false,
      repoTags: ['node:22-alpine'],
      imageName: 'node',
      sizeBytes: 180 * MB,
      refCount: 0,
      containerCount: 0,
    },
  },
  {
    kind: 'image',
    dockerId: 'f0e9d8c7b6a5',
    name: 'foundana-api:dev',
    sizeBytes: gb(1.6),
    inUse: false,
    createdAt: '2026-10-21T14:12:45Z',
    meta: {
      dangling: false,
      repoTags: ['foundana-api:dev'],
      imageName: 'foundana-api',
      sizeBytes: gb(1.6),
      refCount: 0,
      containerCount: 0,
    },
  },
  // Containers: one running, two stopped.
  {
    kind: 'container',
    dockerId: '7a3f9d2c1b40',
    name: 'supabase_db_signjive',
    sizeBytes: 84 * MB,
    inUse: true,
    createdAt: '2026-11-03T08:15:00Z',
    meta: {
      state: 'running',
      status: 'Up 6 days (healthy)',
      imageName: 'supabase/postgres:15.8.1.060',
      mountDestinations: ['/var/lib/postgresql/data'],
    },
  },
  {
    kind: 'container',
    dockerId: 'e41b7c9a05d3',
    name: 'signjive-web-1',
    sizeBytes: 12 * MB,
    inUse: true,
    createdAt: '2026-11-28T09:45:10Z',
    meta: { state: 'running', status: 'Up 2 days', imageName: 'signjive-web:latest' },
  },
  {
    kind: 'container',
    dockerId: '0d8c2f6b9e17',
    name: 'foundana-redis-1',
    sizeBytes: 3 * MB,
    inUse: false,
    createdAt: '2026-10-11T19:02:33Z',
    meta: {
      state: 'exited',
      status: 'Exited (0) 3 weeks ago',
      imageName: 'redis:7',
      mountDestinations: ['/data'],
    },
  },
  {
    kind: 'container',
    dockerId: 'b25f8e1d7c04',
    name: 'rag-lab-qdrant-1',
    sizeBytes: 21 * MB,
    inUse: false,
    createdAt: '2026-09-30T11:48:20Z',
    meta: { state: 'exited', status: 'Exited (137) 5 weeks ago', imageName: 'qdrant/qdrant:v1.12' },
  },
  // Volumes: in use, database, plain.
  {
    kind: 'volume',
    dockerId: 'supabase_db_signjive',
    name: 'supabase_db_signjive',
    sizeBytes: gb(4.2),
    inUse: true,
    createdAt: '2026-08-19T12:01:00Z',
    meta: {
      driver: 'local',
      sizeBytes: gb(4.2),
      refCount: 1,
      referencedByContainers: ['supabase_db_signjive'],
      mountDestinations: ['/var/lib/postgresql/data'],
    },
  },
  {
    kind: 'volume',
    dockerId: 'foundana_pgdata',
    name: 'foundana_pgdata',
    sizeBytes: gb(8.7),
    inUse: false,
    createdAt: '2026-06-12T10:00:00Z',
    meta: { driver: 'local', sizeBytes: gb(8.7), refCount: 0 },
    databaseSignal: true,
  },
  {
    kind: 'volume',
    dockerId: 'signjive_next_cache',
    name: 'signjive_next_cache',
    sizeBytes: gb(2.4),
    inUse: false,
    createdAt: '2026-09-01T08:00:00Z',
    meta: { driver: 'local', sizeBytes: gb(2.4), refCount: 0 },
  },
  {
    kind: 'volume',
    dockerId: 'rag_lab_models',
    name: 'rag_lab_models',
    sizeBytes: gb(5.8),
    inUse: false,
    createdAt: '2026-07-22T16:30:00Z',
    meta: { driver: 'local', sizeBytes: gb(5.8), refCount: 0 },
  },
  // Bulk actions with Docker's own reclaimable estimate.
  {
    kind: 'action',
    dockerId: 'builder-prune',
    name: 'Build cache',
    sizeBytes: gb(12.9),
    inUse: false,
    createdAt: '',
    meta: { sizeBytes: gb(12.9) },
  },
  {
    kind: 'action',
    dockerId: 'image-prune',
    name: 'Dangling images',
    sizeBytes: gb(3.5),
    inUse: false,
    createdAt: '',
    meta: { sizeBytes: gb(3.5) },
  },
];

export function buildFixtureDockerInfo(): DockerInfo {
  return {
    state: 'ok',
    contextName: 'desktop-linux',
    daemonId: 'f3b1a6e2-7c04-4d95-9a18-2e6c0b5d71f4',
    vmDiskBytes: gb(65.1),
  };
}

/** Fresh copy of the full dataset: 15 worktrees across 5 repos, 16 Docker items. */
export function buildFixtureData(scannedAt: number = FIXTURE_SCANNED_AT): FixtureData {
  const worktrees: WorktreeItem[] = [];
  const trees: Record<string, SizeNode> = {};
  for (const spec of WORKTREE_SPECS) {
    const { item, tree } = worktree(spec, scannedAt);
    worktrees.push(item);
    if (tree) trees[item.itemId] = tree;
  }
  return { worktrees, dockerItems: DOCKER_SPECS.map(dockerItem), trees };
}

/** A complete, successful scan of the fixture dataset. */
export function buildFixtureScan(scannedAt: number = FIXTURE_SCANNED_AT): ScanResult {
  const { worktrees, dockerItems } = buildFixtureData(scannedAt);
  return {
    final: true,
    scannedAt,
    worktrees,
    dockerItems,
    docker: buildFixtureDockerInfo(),
    deniedPaths: [],
  };
}

// ---------------------------------------------------------------------------------------------
// Large scan
// ---------------------------------------------------------------------------------------------

export interface LargeScan {
  scan: ScanResult;
  /** One leaf per worktree, nested so no node has more than 200 children. */
  tree: SizeNode;
  leafCount: number;
}

const WORKTREES_PER_BULK_REPO = 50;

/** `count` worktrees (and as many tree leaves) for list-virtualisation and layout stress tests. */
export function buildLargeScan(count: number, scannedAt: number = FIXTURE_SCANNED_AT): LargeScan {
  const worktrees: WorktreeItem[] = [];
  const leaves: SizeNode[] = [];
  for (let i = 0; i < count; i += 1) {
    const repo = `bulk-repo-${String(Math.floor(i / WORKTREES_PER_BULK_REPO) + 1).padStart(3, '0')}`;
    const kind = i % 7;
    const { item } = worktree(
      {
        repo,
        path: `${BASE}/bulk/${repo}/wt-${String(i + 1).padStart(5, '0')}`,
        branch: `bulk/branch-${i + 1}`,
        head: (i + 1).toString(16).padStart(40, '0'),
        profile: null,
        totalBytes: 50 * MB + ((i * 7919) % 900) * MB,
        flags: {
          primary: i % WORKTREES_PER_BULK_REPO === 0,
          merged: kind === 1,
          dirty: kind === 2,
          stale: kind === 3,
          unpushed: kind === 4 ? 2 : 0,
        },
        dirtyFiles: kind === 2 ? 3 : 0,
        idleDays: 1 + (i % 90),
      },
      scannedAt,
    );
    worktrees.push(item);
    leaves.push({ name: `wt-${i + 1}`, sizeBytes: item.sizeBytes ?? 1 });
  }
  const top = nestUnderLimit(leaves, 'group');
  return {
    scan: {
      final: true,
      scannedAt,
      worktrees,
      dockerItems: [],
      docker: buildFixtureDockerInfo(),
      deniedPaths: [],
    },
    tree: {
      name: 'bulk',
      sizeBytes: top.reduce((sum, n) => sum + n.sizeBytes, 0),
      children: top,
    },
    leafCount: count,
  };
}
