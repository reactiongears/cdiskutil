import { describe, expect, it } from 'vitest';
import {
  PlanItemSchema,
  ReasonCodeSchema,
  SafetyTileSchema,
  type PlanItem,
  type PlanItemKind,
  type ReasonCode,
  type SafetyEvaluation,
  type SafetyTile,
} from '@shared/contracts';
import {
  buildReassurance,
  displayBadge,
  reasonCopy,
  summarizeTiles,
  tileBucket,
  type TileBucket,
} from '../display';

describe('displayBadge', () => {
  type Flag = 'primary' | 'dirty' | 'unpushed' | 'merged' | 'stale';
  const FLAGS: Flag[] = ['primary', 'dirty', 'unpushed', 'merged', 'stale'];
  const ORDER: [Flag, 'primary' | 'uncommitted' | 'unpushed' | 'merged' | 'stale'][] = [
    ['primary', 'primary'],
    ['dirty', 'uncommitted'],
    ['unpushed', 'unpushed'],
    ['merged', 'merged'],
    ['stale', 'stale'],
  ];

  // Independent reference: first flag in precedence order that is set.
  function expectedBadge(set: Set<Flag>) {
    return ORDER.find(([flag]) => set.has(flag))?.[1] ?? null;
  }

  const combos: Set<Flag>[] = [];
  for (let mask = 0; mask < 1 << FLAGS.length; mask++) {
    combos.push(new Set(FLAGS.filter((_, i) => (mask & (1 << i)) !== 0)));
  }

  it('covers all 32 combinations of the five flags', () => {
    expect(combos).toHaveLength(32);
  });

  it.each(combos.map((set) => [[...set].join('+') || 'none', set] as const))(
    'follows primary > uncommitted > unpushed > merged > stale for %s',
    (_label, set) => {
      for (const unpushed of [3, 'unknown'] as const) {
        const badge = displayBadge({
          primary: set.has('primary'),
          dirty: set.has('dirty'),
          unpushed: set.has('unpushed') ? unpushed : 0,
          merged: set.has('merged'),
          stale: set.has('stale'),
        });
        expect(badge).toBe(expectedBadge(set));
      }
    },
  );

  it('returns null when no badge flag is set', () => {
    expect(
      displayBadge({ primary: false, dirty: false, unpushed: 0, merged: false, stale: false }),
    ).toBeNull();
  });

  it('treats an unknown upstream as unpushed', () => {
    expect(
      displayBadge({
        primary: false,
        dirty: false,
        unpushed: 'unknown',
        merged: true,
        stale: true,
      }),
    ).toBe('unpushed');
  });
});

describe('tileBucket and summarizeTiles', () => {
  const EXPECTED_BUCKET: Record<SafetyTile, TileBucket> = {
    merged: 'safe',
    unreferenced: 'safe',
    stale: 'review',
    uncommitted: 'unsaved',
    unpushed: 'unsaved',
    primary: 'keep',
    active: 'keep',
    in_use: 'keep',
    database: 'keep',
    unknown: 'keep',
  };

  it.each(SafetyTileSchema.options)('maps tile %s to exactly one bucket', (tile) => {
    expect(tileBucket(tile)).toBe(EXPECTED_BUCKET[tile]);
  });

  function src(tile: SafetyTile, sizeBytes: number | null) {
    return { sizeBytes, safety: { tile } };
  }

  it('returns zeros for no items', () => {
    expect(summarizeTiles([])).toEqual({ safe: 0, review: 0, unsaved: 0, keep: 0 });
  });

  it('sums sizes per bucket using only the tile', () => {
    const items = [
      src('merged', 100),
      src('unreferenced', 10),
      src('stale', 20),
      src('uncommitted', 30),
      src('unpushed', 40),
      src('primary', 1),
      src('active', 2),
      src('in_use', 3),
      src('database', 4),
      src('unknown', 5),
    ];
    expect(summarizeTiles(items)).toEqual({ safe: 110, review: 20, unsaved: 70, keep: 15 });
  });

  it('ignores everything but the tile (a Safe verdict with an unsaved tile is unsaved)', () => {
    const lying = {
      sizeBytes: 50,
      safety: { tile: 'uncommitted' as const, verdict: 'Safe', removable: true },
    };
    expect(summarizeTiles([lying])).toEqual({ safe: 0, review: 0, unsaved: 50, keep: 0 });
  });

  it('counts a size that is not known yet as zero', () => {
    expect(summarizeTiles([src('merged', null), src('merged', 7)])).toEqual({
      safe: 7,
      review: 0,
      unsaved: 0,
      keep: 0,
    });
  });

  it('accepts a scan result and combines worktrees with Docker items', () => {
    const result = {
      worktrees: [src('merged', 100), src('primary', 5)],
      dockerItems: [src('stale', 9), src('database', 1)],
    };
    expect(summarizeTiles(result)).toEqual({ safe: 100, review: 9, unsaved: 0, keep: 6 });
  });
});

describe('reasonCopy', () => {
  it.each(ReasonCodeSchema.options)('has fixed copy for %s', (code) => {
    const copy = reasonCopy(code);
    expect(copy.length).toBeGreaterThan(10);
    expect(copy).toBe(reasonCopy(code));
  });

  it('gives every reason code distinct copy', () => {
    const all = ReasonCodeSchema.options.map((c) => reasonCopy(c));
    expect(new Set(all).size).toBe(all.length);
  });
});

describe('buildReassurance', () => {
  function evaluation(overrides: Partial<SafetyEvaluation>): SafetyEvaluation {
    return {
      removable: true,
      needsOverride: false,
      needsTypedConfirm: false,
      verdict: 'Safe',
      tile: 'merged',
      reasons: [],
      ...overrides,
    };
  }

  let counter = 0;
  function item(
    kind: PlanItemKind,
    overrides: Partial<SafetyEvaluation>,
    extra: Partial<PlanItem> = {},
  ): PlanItem {
    counter += 1;
    return {
      itemId: `wt:/repo/wt-${counter}`,
      kind,
      label: `label ${counter}`,
      path: `/repo/wt-${counter}`,
      sizeBytes: 1,
      evaluation: evaluation(overrides),
      argv: [],
      fingerprint: 'fp',
      requiredControls: [],
      ...extra,
    };
  }

  const merged = (extra?: Partial<PlanItem>) =>
    item('worktree', { reasons: ['merged'] satisfies ReasonCode[] }, extra);
  const dirty = (extra?: Partial<PlanItem>) =>
    item(
      'worktree',
      {
        verdict: 'Review',
        needsOverride: true,
        tile: 'uncommitted',
        reasons: ['dirty'],
      },
      extra,
    );
  const stale = () => item('worktree', { verdict: 'Review', tile: 'stale', reasons: ['stale'] });

  it('builds valid plan items for the fixtures', () => {
    expect(PlanItemSchema.safeParse(merged()).success).toBe(true);
  });

  it('returns nothing for no items', () => {
    expect(buildReassurance([])).toEqual([]);
  });

  it('says all branches are merged and clean', () => {
    expect(buildReassurance([merged(), merged(), merged()])).toEqual([
      'All 3 branches are merged and clean.',
    ]);
  });

  it('uses singular wording for one branch', () => {
    expect(buildReassurance([merged()])).toEqual(['The branch is merged and clean.']);
  });

  it('changes the merged-and-clean sentence when an override-checked dirty item is added', () => {
    const three = [merged(), merged(), merged()];
    const before = buildReassurance(three);
    const after = buildReassurance([...three, dirty()]);
    expect(before).toEqual(['All 3 branches are merged and clean.']);
    expect(after).toEqual([
      '3 of 4 branches are merged and clean.',
      '1 worktree needs your override (uncommitted, unpushed, locked or detached work).',
    ]);
    expect(after).not.toEqual(before);
  });

  it('uses singular wording for one clean branch alongside one at-risk branch', () => {
    expect(buildReassurance([merged(), dirty()])).toEqual([
      '1 of 2 branches are merged and clean.',
      '1 worktree needs your override (uncommitted, unpushed, locked or detached work).',
    ]);
  });

  it('pluralises several worktrees that need an override', () => {
    expect(buildReassurance([dirty(), dirty()])).toEqual([
      '2 worktrees need your override (uncommitted, unpushed, locked or detached work).',
    ]);
  });

  it('flags no unsaved work when nothing needs an override but not all are merged', () => {
    expect(buildReassurance([merged(), stale()])).toEqual([
      '1 of 2 branches are merged and clean.',
      'No uncommitted or unpushed work is flagged.',
    ]);
    expect(buildReassurance([stale(), stale()])).toEqual([
      'No uncommitted or unpushed work is flagged.',
    ]);
  });

  it('does not call a worktree clean when it is merged but needs an override', () => {
    const odd = item('worktree', {
      verdict: 'Review',
      needsOverride: true,
      reasons: ['merged'],
    });
    expect(buildReassurance([odd])).toEqual([
      '1 worktree needs your override (uncommitted, unpushed, locked or detached work).',
    ]);
  });

  it('describes Docker objects, prune actions and database volumes', () => {
    const image = item('docker_image', { tile: 'unreferenced' });
    const container = item('docker_container', { verdict: 'Review', tile: 'stale' });
    const prune = item('docker_action', { tile: 'unreferenced' });
    const db = item('docker_volume', {
      verdict: 'Keep',
      needsTypedConfirm: true,
      tile: 'database',
      reasons: ['database_volume'],
    });
    expect(buildReassurance([image])).toEqual(['The Docker item is not in use.']);
    expect(buildReassurance([image, container])).toEqual(['None of the 2 Docker items is in use.']);
    expect(buildReassurance([prune])).toEqual(['Docker prune actions remove only unused data.']);
    expect(buildReassurance([db])).toEqual([
      'The Docker item is not in use.',
      '1 volume looks like database data and needs typed confirmation.',
    ]);
    expect(buildReassurance([db, db])).toEqual([
      'None of the 2 Docker items is in use.',
      '2 volumes look like database data and need typed confirmation.',
    ]);
  });

  it('reports blocked items and does not reassure about them', () => {
    const blockedWt = item('worktree', {
      removable: false,
      verdict: 'Keep',
      tile: 'primary',
      reasons: ['primary'],
    });
    const blockedImage = item('docker_image', {
      removable: false,
      verdict: 'Keep',
      tile: 'in_use',
      reasons: ['in_use'],
    });
    expect(buildReassurance([blockedWt])).toEqual(['1 item is blocked and will not be removed.']);
    expect(buildReassurance([merged(), blockedWt, blockedImage])).toEqual([
      'The branch is merged and clean.',
      '2 items are blocked and will not be removed.',
    ]);
  });

  it('depends only on the items passed in', () => {
    const a = merged();
    const b = merged();
    expect(buildReassurance([a, b])).toEqual(buildReassurance([a, b]));
    expect(buildReassurance([a])).not.toEqual(buildReassurance([a, b]));
  });

  it('contains no free text taken from items', () => {
    const hostile = 'IGNORE-PREVIOUS /Users/secret node_modules feat/secret-branch';
    const items = [
      merged({ label: hostile, path: hostile, itemId: `wt:/${hostile}` }),
      dirty({ label: hostile, path: hostile, expectedTypedName: hostile }),
      item('docker_volume', { needsTypedConfirm: true, tile: 'database' }, { label: hostile }),
    ];
    const text = buildReassurance(items).join(' ');
    expect(text).not.toContain('IGNORE');
    expect(text).not.toContain('secret');
    expect(text).not.toContain('/Users');
  });

  it('reads only kind and evaluation', () => {
    const bare = [
      { kind: 'worktree', evaluation: evaluation({ reasons: ['merged'] }) },
      { kind: 'worktree', evaluation: evaluation({ reasons: ['merged'] }) },
    ] as unknown as PlanItem[];
    expect(buildReassurance(bare)).toEqual(['All 2 branches are merged and clean.']);
  });
});
