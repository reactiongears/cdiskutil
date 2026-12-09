import { describe, expect, it } from 'vitest';
import type {
  CleanupAction,
  DockerItem,
  FreshStatus,
  ReasonCode,
  SafetyEvaluation,
  SafetyTile,
  Verdict,
  WorktreeItem,
} from '@shared/contracts';
import { SafetyEvaluationSchema } from '@shared/contracts';
import { evaluateSafety } from '../evaluate-safety';

type WorktreeFresh = Extract<FreshStatus, { kind: 'worktree' }>;
type DockerFresh = Extract<FreshStatus, { kind: 'docker' }>;
type DockerKind = DockerFresh['dockerKind'];

function worktreeItem(primary = false): Omit<WorktreeItem, 'safety'> {
  return {
    itemId: 'wt:/repo/wt',
    path: '/repo/wt',
    repo: 'repo',
    branch: 'feat',
    headSha: 'abc123',
    flags: {
      primary,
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
    lastTouchedSource: 'head_commit',
    sizeBytes: 1,
    breakdown: [],
    buildDirs: [],
    ahead: null,
    behind: null,
  };
}

function dockerItem(dockerKind: DockerKind, dangling?: boolean): Omit<DockerItem, 'safety'> {
  return {
    itemId: 'dk:image:abcdef123456',
    dockerKind,
    dockerId: 'abcdef123456',
    name: 'thing',
    sizeBytes: 1,
    inUse: false,
    createdAt: '2026-01-01',
    meta: dangling === undefined ? {} : { dangling },
  };
}

function wt(overrides: Partial<Omit<WorktreeFresh, 'kind'>> = {}): WorktreeFresh {
  return {
    kind: 'worktree',
    primary: false,
    merged: false,
    dirty: false,
    unpushed: 0,
    detached: false,
    locked: false,
    prunable: false,
    missing: false,
    stale: false,
    operationInProgress: false,
    volumeMounted: true,
    ...overrides,
  };
}

function dk(
  dockerKind: DockerKind,
  overrides: Partial<Omit<DockerFresh, 'kind' | 'dockerKind'>> = {},
): DockerFresh {
  return {
    kind: 'docker',
    dockerKind,
    inUse: false,
    databaseSignal: false,
    daemonOk: true,
    ...overrides,
  };
}

interface Expected {
  verdict: Verdict;
  removable: boolean;
  needsOverride?: boolean;
  needsTypedConfirm?: boolean;
  tile: SafetyTile;
  reasons: ReasonCode[];
}

function expectEval(actual: SafetyEvaluation, expected: Expected): void {
  expect(actual).toEqual({
    removable: expected.removable,
    needsOverride: expected.needsOverride ?? false,
    needsTypedConfirm: expected.needsTypedConfirm ?? false,
    verdict: expected.verdict,
    tile: expected.tile,
    reasons: expected.reasons,
  });
  // Every result must be a valid contract value.
  expect(SafetyEvaluationSchema.safeParse(actual).success).toBe(true);
}

const REMOVE_ACTIONS: CleanupAction[] = ['remove', 'remove_with_branch'];

describe('evaluateSafety: worktree remove / remove_with_branch', () => {
  describe.each(REMOVE_ACTIONS)('action %s', (action) => {
    const cases: [string, Partial<Omit<WorktreeFresh, 'kind'>>, Expected][] = [
      [
        'primary is Keep and blocked',
        { primary: true },
        { verdict: 'Keep', removable: false, tile: 'primary', reasons: ['primary'] },
      ],
      [
        'primary wins over missing, dirty and merged (first match wins)',
        { primary: true, missing: true, dirty: true, merged: true },
        { verdict: 'Keep', removable: false, tile: 'primary', reasons: ['primary'] },
      ],
      [
        'missing with volume mounted is Safe (prune)',
        { missing: true },
        { verdict: 'Safe', removable: true, tile: 'unreferenced', reasons: ['missing'] },
      ],
      [
        'prunable with volume mounted is Safe (prune)',
        { prunable: true },
        { verdict: 'Safe', removable: true, tile: 'unreferenced', reasons: ['prunable'] },
      ],
      [
        'missing and prunable with volume mounted lists both reasons',
        { missing: true, prunable: true },
        {
          verdict: 'Safe',
          removable: true,
          tile: 'unreferenced',
          reasons: ['missing', 'prunable'],
        },
      ],
      [
        'missing with volume unmounted is blocked',
        { missing: true, volumeMounted: false },
        {
          verdict: 'Keep',
          removable: false,
          tile: 'unknown',
          reasons: ['volume_unmounted', 'missing'],
        },
      ],
      [
        'prunable with volume unmounted is blocked',
        { prunable: true, volumeMounted: false },
        {
          verdict: 'Keep',
          removable: false,
          tile: 'unknown',
          reasons: ['volume_unmounted', 'prunable'],
        },
      ],
      [
        'locked and missing with volume mounted needs an override (never Safe)',
        { missing: true, locked: true },
        {
          verdict: 'Review',
          removable: true,
          needsOverride: true,
          tile: 'stale',
          reasons: ['missing', 'locked'],
        },
      ],
      [
        'missing wins over dirty flags (first match wins)',
        { missing: true, dirty: true, unpushed: 4 },
        { verdict: 'Safe', removable: true, tile: 'unreferenced', reasons: ['missing'] },
      ],
      [
        'dirty is Review with override and unsaved tile',
        { dirty: true },
        {
          verdict: 'Review',
          removable: true,
          needsOverride: true,
          tile: 'uncommitted',
          reasons: ['dirty'],
        },
      ],
      [
        'dirty beats merged',
        { dirty: true, merged: true },
        {
          verdict: 'Review',
          removable: true,
          needsOverride: true,
          tile: 'uncommitted',
          reasons: ['dirty'],
        },
      ],
      [
        'operation in progress is Review with override and unsaved tile',
        { operationInProgress: true },
        {
          verdict: 'Review',
          removable: true,
          needsOverride: true,
          tile: 'uncommitted',
          reasons: ['operation_in_progress'],
        },
      ],
      [
        'unpushed commits are Review with override and unsaved tile',
        { unpushed: 3 },
        {
          verdict: 'Review',
          removable: true,
          needsOverride: true,
          tile: 'unpushed',
          reasons: ['unpushed'],
        },
      ],
      [
        'unpushed unknown fails closed to Review with override',
        { unpushed: 'unknown' },
        {
          verdict: 'Review',
          removable: true,
          needsOverride: true,
          tile: 'unpushed',
          reasons: ['unpushed_unknown'],
        },
      ],
      [
        'unpushed unknown beats merged',
        { unpushed: 'unknown', merged: true },
        {
          verdict: 'Review',
          removable: true,
          needsOverride: true,
          tile: 'unpushed',
          reasons: ['unpushed_unknown'],
        },
      ],
      [
        'locked is Review with override and review tile',
        { locked: true },
        {
          verdict: 'Review',
          removable: true,
          needsOverride: true,
          tile: 'stale',
          reasons: ['locked'],
        },
      ],
      [
        'detached is Review with override and review tile',
        { detached: true },
        {
          verdict: 'Review',
          removable: true,
          needsOverride: true,
          tile: 'stale',
          reasons: ['detached'],
        },
      ],
      [
        'every risk lists every reason; dirty decides the tile',
        {
          dirty: true,
          operationInProgress: true,
          unpushed: 2,
          locked: true,
          detached: true,
          merged: true,
          stale: true,
        },
        {
          verdict: 'Review',
          removable: true,
          needsOverride: true,
          tile: 'uncommitted',
          reasons: ['dirty', 'operation_in_progress', 'unpushed', 'locked', 'detached'],
        },
      ],
      [
        'unpushed decides the tile when nothing is dirty, even with locked',
        { unpushed: 1, locked: true },
        {
          verdict: 'Review',
          removable: true,
          needsOverride: true,
          tile: 'unpushed',
          reasons: ['unpushed', 'locked'],
        },
      ],
      [
        'merged and clean is Safe',
        { merged: true },
        { verdict: 'Safe', removable: true, tile: 'merged', reasons: ['merged'] },
      ],
      [
        'merged beats stale',
        { merged: true, stale: true },
        { verdict: 'Safe', removable: true, tile: 'merged', reasons: ['merged'] },
      ],
      [
        'stale is Review without override',
        { stale: true },
        { verdict: 'Review', removable: true, tile: 'stale', reasons: ['stale'] },
      ],
      [
        'clean, unmerged and recent is Keep but still removable without override',
        {},
        { verdict: 'Keep', removable: true, tile: 'active', reasons: ['recently_touched'] },
      ],
    ];

    it.each(cases)('%s', (_name, fresh, expected) => {
      expectEval(evaluateSafety(worktreeItem(), wt(fresh), action), expected);
    });

    it('treats the item as primary even when fresh status says otherwise', () => {
      expectEval(evaluateSafety(worktreeItem(true), wt(), action), {
        verdict: 'Keep',
        removable: false,
        tile: 'primary',
        reasons: ['primary'],
      });
    });
  });

  it('defaults the action to remove', () => {
    expect(evaluateSafety(worktreeItem(), wt({ merged: true }))).toEqual(
      evaluateSafety(worktreeItem(), wt({ merged: true }), 'remove'),
    );
  });

  it('gives remove and remove_with_branch identical results for every case', () => {
    const fresh = wt({ dirty: true, unpushed: 2 });
    expect(evaluateSafety(worktreeItem(), fresh, 'remove_with_branch')).toEqual(
      evaluateSafety(worktreeItem(), fresh, 'remove'),
    );
  });
});

describe('evaluateSafety: worktree clear_build_dirs', () => {
  const cases: [string, boolean, Partial<Omit<WorktreeFresh, 'kind'>>, Expected][] = [
    [
      'primary is blocked',
      false,
      { primary: true },
      { verdict: 'Keep', removable: false, tile: 'primary', reasons: ['primary'] },
    ],
    [
      'primary per the item is blocked even if fresh disagrees',
      true,
      {},
      { verdict: 'Keep', removable: false, tile: 'primary', reasons: ['primary'] },
    ],
    [
      'missing is blocked',
      false,
      { missing: true },
      { verdict: 'Keep', removable: false, tile: 'unknown', reasons: ['missing'] },
    ],
    [
      'unmounted volume is blocked',
      false,
      { volumeMounted: false },
      { verdict: 'Keep', removable: false, tile: 'unknown', reasons: ['volume_unmounted'] },
    ],
    [
      'a clean worktree is Safe',
      false,
      {},
      { verdict: 'Safe', removable: true, tile: 'unreferenced', reasons: [] },
    ],
    [
      'a dirty, unpushed, locked worktree is still Safe with no override (only ignored dirs go)',
      false,
      { dirty: true, unpushed: 5, locked: true, detached: true },
      { verdict: 'Safe', removable: true, tile: 'unreferenced', reasons: [] },
    ],
    [
      'prunable (not missing) is Safe',
      false,
      { prunable: true },
      { verdict: 'Safe', removable: true, tile: 'unreferenced', reasons: [] },
    ],
  ];

  it.each(cases)('%s', (_name, itemPrimary, fresh, expected) => {
    expectEval(evaluateSafety(worktreeItem(itemPrimary), wt(fresh), 'clear_build_dirs'), expected);
  });
});

describe('evaluateSafety: docker', () => {
  describe('action items', () => {
    it.each(['remove', 'remove_with_branch'] as const)('are Safe for %s', (action) => {
      expectEval(evaluateSafety(dockerItem('action'), dk('action'), action), {
        verdict: 'Safe',
        removable: true,
        tile: 'unreferenced',
        reasons: [],
      });
    });
  });

  describe('containers', () => {
    it('running (inUse true) is Keep and blocked', () => {
      expectEval(evaluateSafety(dockerItem('container'), dk('container', { inUse: true })), {
        verdict: 'Keep',
        removable: false,
        tile: 'active',
        reasons: ['in_use'],
      });
    });
    it('unknown state fails closed to Keep and blocked', () => {
      expectEval(evaluateSafety(dockerItem('container'), dk('container', { inUse: 'unknown' })), {
        verdict: 'Keep',
        removable: false,
        tile: 'unknown',
        reasons: ['in_use_unknown'],
      });
    });
    it('stopped is Review without override', () => {
      expectEval(evaluateSafety(dockerItem('container'), dk('container')), {
        verdict: 'Review',
        removable: true,
        tile: 'stale',
        reasons: ['unreferenced_no_signal'],
      });
    });
  });

  describe('images', () => {
    it('inUse true is Keep and blocked', () => {
      expectEval(evaluateSafety(dockerItem('image', true), dk('image', { inUse: true })), {
        verdict: 'Keep',
        removable: false,
        tile: 'in_use',
        reasons: ['in_use'],
      });
    });
    it("inUse 'unknown' fails closed to Keep and blocked, even when dangling", () => {
      expectEval(evaluateSafety(dockerItem('image', true), dk('image', { inUse: 'unknown' })), {
        verdict: 'Keep',
        removable: false,
        tile: 'unknown',
        reasons: ['in_use_unknown'],
      });
    });
    it('dangling and unused is Safe', () => {
      expectEval(evaluateSafety(dockerItem('image', true), dk('image')), {
        verdict: 'Safe',
        removable: true,
        tile: 'unreferenced',
        reasons: [],
      });
    });
    it('tagged and unused is Review', () => {
      expectEval(evaluateSafety(dockerItem('image', false), dk('image')), {
        verdict: 'Review',
        removable: true,
        tile: 'stale',
        reasons: ['unreferenced_no_signal'],
      });
    });
    it('missing dangling data fails closed to Review, never Safe', () => {
      expectEval(evaluateSafety(dockerItem('image'), dk('image')), {
        verdict: 'Review',
        removable: true,
        tile: 'stale',
        reasons: ['unreferenced_no_signal'],
      });
    });
  });

  describe('volumes', () => {
    it('inUse true is Keep and blocked, even with a database signal', () => {
      expectEval(
        evaluateSafety(dockerItem('volume'), dk('volume', { inUse: true, databaseSignal: true })),
        { verdict: 'Keep', removable: false, tile: 'in_use', reasons: ['in_use'] },
      );
    });
    it("inUse 'unknown' fails closed to Keep and blocked", () => {
      expectEval(evaluateSafety(dockerItem('volume'), dk('volume', { inUse: 'unknown' })), {
        verdict: 'Keep',
        removable: false,
        tile: 'unknown',
        reasons: ['in_use_unknown'],
      });
    });
    it('a database-signal volume is Keep, still removable, with typed confirmation', () => {
      expectEval(evaluateSafety(dockerItem('volume'), dk('volume', { databaseSignal: true })), {
        verdict: 'Keep',
        removable: true,
        needsTypedConfirm: true,
        tile: 'database',
        reasons: ['database_volume'],
      });
    });
    it('any other unused volume is Review (spec wins over the mockup)', () => {
      expectEval(evaluateSafety(dockerItem('volume'), dk('volume')), {
        verdict: 'Review',
        removable: true,
        tile: 'stale',
        reasons: ['unreferenced_no_signal'],
      });
    });
  });

  describe.each(['action', 'container', 'image', 'volume'] as const)(
    'daemon unavailable (%s)',
    (kind) => {
      it('is Keep and blocked', () => {
        expectEval(evaluateSafety(dockerItem(kind, true), dk(kind, { daemonOk: false })), {
          verdict: 'Keep',
          removable: false,
          tile: 'unknown',
          reasons: ['daemon_unavailable'],
        });
      });
    },
  );
});

describe('evaluateSafety: fail closed', () => {
  const closed: Expected = { verdict: 'Keep', removable: false, tile: 'unknown', reasons: [] };

  it('rejects a worktree status paired with a docker item', () => {
    expectEval(evaluateSafety(dockerItem('image'), wt({ merged: true })), closed);
  });

  it('rejects a docker status paired with a worktree item', () => {
    expectEval(evaluateSafety(worktreeItem(), dk('image')), closed);
  });

  it('rejects a docker status whose kind differs from the item kind', () => {
    expectEval(evaluateSafety(dockerItem('volume'), dk('image')), closed);
  });

  it('rejects clear_build_dirs for docker items', () => {
    expectEval(evaluateSafety(dockerItem('action'), dk('action'), 'clear_build_dirs'), closed);
  });

  it('rejects a missing fresh status', () => {
    expectEval(evaluateSafety(worktreeItem(), undefined as unknown as FreshStatus), closed);
    expectEval(evaluateSafety(worktreeItem(), null as unknown as FreshStatus), closed);
  });

  it('rejects a fresh status with a missing required field', () => {
    const partial: Partial<WorktreeFresh> = wt({ merged: true });
    delete partial.volumeMounted;
    expectEval(evaluateSafety(worktreeItem(), partial as unknown as FreshStatus), closed);
  });

  it.each([-1, 1.5, Number.NaN, null, '3'])('rejects an invalid unpushed value %s', (bad) => {
    const fresh = { ...wt({ merged: true }), unpushed: bad } as unknown as FreshStatus;
    expectEval(evaluateSafety(worktreeItem(), fresh), closed);
  });

  it("rejects a non-boolean, non-'unknown' docker inUse", () => {
    const fresh = { ...dk('image'), inUse: 'maybe' } as unknown as FreshStatus;
    expectEval(evaluateSafety(dockerItem('image', true), fresh), closed);
  });

  it('rejects an unrecognised status kind', () => {
    const fresh = { kind: 'other' } as unknown as FreshStatus;
    expectEval(evaluateSafety(worktreeItem(), fresh), closed);
  });

  it('returns a fresh result object each call', () => {
    const a = evaluateSafety(worktreeItem(), undefined as unknown as FreshStatus);
    const b = evaluateSafety(worktreeItem(), undefined as unknown as FreshStatus);
    a.reasons.push('primary');
    expect(b.reasons).toEqual([]);
  });
});
