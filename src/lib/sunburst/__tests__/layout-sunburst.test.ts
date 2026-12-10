import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { SunburstNode } from '../build-hierarchy';
import {
  arcColor,
  arcHsl,
  GRADIENT_RADIUS,
  RING_GRADIENT_STOPS,
  RING_RADII,
  ringRadii,
} from '../color';
import { layoutSunburst, SMALL_SUFFIX, type Arc } from '../layout-sunburst';

const TAU = 2 * Math.PI;
const DEG = Math.PI / 180;

function leaf(id: string, sizeBytes: number): SunburstNode {
  return { id, name: id, sizeBytes };
}

function node(id: string, children: SunburstNode[]): SunburstNode {
  return { id, name: id, sizeBytes: 0, children };
}

/** root (360000 bytes = 1/1000 degree each) -> A (leaves `aKids`) + B (rest). */
function twoBranch(aKids: SunburstNode[], total = 360_000): SunburstNode {
  const aTotal = aKids.reduce((s, k) => s + k.sizeBytes, 0);
  return node('root', [node('A', aKids), leaf('B', total - aTotal)]);
}

function byId(arcs: Arc[]): Map<string, Arc> {
  return new Map(arcs.map((a) => [a.id, a]));
}

function span(a: Arc): number {
  return a.endAngle - a.startAngle;
}

function chain(levels: number): SunburstNode {
  let cur: SunburstNode = node(`n${levels}`, [leaf(`n${levels}-x`, 10), leaf(`n${levels}-y`, 10)]);
  for (let i = levels - 1; i >= 0; i -= 1) {
    cur = node(`n${i}`, [cur, leaf(`n${i}-x`, 10)]);
  }
  return cur;
}

describe('ring geometry', () => {
  it('has golden inner and outer radii for depths 0 to 5', () => {
    const expected: [number, number][] = [
      [64, 108],
      [111, 145.32],
      [148.32, 175.0896],
      [178.0896, 198.969888],
      [201.969888, 218.25651264],
      [221.25651264, 233.96007985920002],
    ];
    expect(RING_RADII).toHaveLength(6);
    expected.forEach(([inner, outer], d) => {
      expect(RING_RADII[d]!.inner).toBeCloseTo(inner, 8);
      expect(RING_RADII[d]!.outer).toBeCloseTo(outer, 8);
      expect(ringRadii(d).inner).toBeCloseTo(inner, 8);
    });
  });

  it('emits arcs at the golden radii and never beyond 6 rings', () => {
    const arcs = layoutSunburst(chain(9), 'n0');
    const depths = new Set(arcs.map((a) => a.depth));
    expect(Math.max(...depths)).toBe(5);
    expect(depths.size).toBe(6);
    for (const a of arcs) {
      expect(a.innerRadius).toBe(RING_RADII[a.depth]!.inner);
      expect(a.outerRadius).toBe(RING_RADII[a.depth]!.outer);
    }
    const deep = arcs.filter((a) => a.depth === 5);
    expect(deep.length).toBeGreaterThan(0);
    expect(deep.some((a) => a.hasChildren)).toBe(true);
  });

  it('honours a smaller maxRings', () => {
    const arcs = layoutSunburst(chain(9), 'n0', { maxRings: 3 });
    expect(Math.max(...arcs.map((a) => a.depth))).toBe(2);
  });

  it('produces path data from d3-shape arc', () => {
    const arcs = layoutSunburst(twoBranch([leaf('a1', 50_000), leaf('a2', 40_000)]), 'root');
    for (const a of arcs) expect(a.d).toMatch(/^M[-\d.,]+A[-\d.,\s]+/);
  });
});

describe('angular spans', () => {
  it('children spans sum to the parent span', () => {
    const tree = node('root', [
      node('A', [leaf('a1', 700), leaf('a2', 200), leaf('a3', 100)]),
      node('B', [leaf('b1', 1500), leaf('b2', 500)]),
      leaf('C', 1000),
    ]);
    const arcs = layoutSunburst(tree, 'root');
    const all = byId(arcs);
    for (const parent of arcs) {
      const kids = arcs.filter((a) => a.parentId === parent.id);
      if (kids.length === 0) continue;
      expect(kids.reduce((s, k) => s + span(k), 0)).toBeCloseTo(span(parent), 9);
      expect(all.get(kids[0]!.id)).toBeDefined();
    }
    expect(span(arcs.find((a) => a.id === 'root')!)).toBeCloseTo(TAU, 9);
  });

  it('sorts siblings by size, largest first', () => {
    const arcs = layoutSunburst(
      node('root', [leaf('s', 100), leaf('l', 700), leaf('m', 200)]),
      'root',
      { minFraction: 0, minAngleDeg: 0 },
    );
    const order = arcs
      .filter((a) => a.depth === 1)
      .sort((a, b) => a.startAngle - b.startAngle)
      .map((a) => a.id);
    expect(order).toEqual(['l', 'm', 's']);
  });
});

describe('merge rule', () => {
  it('merges a 0.49 degree arc', () => {
    const arcs = layoutSunburst(twoBranch([leaf('big', 89_510), leaf('tiny', 490)]), 'root');
    const ids = byId(arcs);
    expect(ids.has('tiny')).toBe(false);
    const merged = ids.get(`A${SMALL_SUFFIX}`)!;
    expect(merged.merged).toBe(true);
    expect(merged.name).toBe('smaller objects…');
    expect(span(merged) / DEG).toBeCloseTo(0.49, 9);
  });

  it('keeps an arc of exactly 0.5 degrees', () => {
    const arcs = layoutSunburst(twoBranch([leaf('big', 89_500), leaf('edge', 500)]), 'root');
    const ids = byId(arcs);
    expect(ids.has('edge')).toBe(true);
    expect(ids.has(`A${SMALL_SUFFIX}`)).toBe(false);
    expect(span(ids.get('edge')!) / DEG).toBeCloseTo(0.5, 9);
  });

  it('merges an arc under 0.5% of its parent even when wider than 0.5 degrees', () => {
    // A is 270 degrees; 1080 bytes = 1.08 degrees but only 0.4% of A.
    const arcs = layoutSunburst(
      twoBranch([leaf('big', 268_920), leaf('pct', 1_080)], 360_000 + 180_000),
      'root',
    );
    const ids = byId(arcs);
    expect(span(ids.get(`A${SMALL_SUFFIX}`)!) / DEG).toBeGreaterThan(0.5);
    expect(ids.has('pct')).toBe(false);
    // 0.6% of A survives.
    const kept = layoutSunburst(
      twoBranch([leaf('big', 268_920 - 540), leaf('ok', 1_620)], 360_000 + 180_000 - 540),
      'root',
    );
    expect(byId(kept).has('ok')).toBe(true);
  });

  it('sizes the merged node as the sum of the arcs it replaces, one per parent', () => {
    const tree = twoBranch([
      leaf('big', 88_810),
      leaf('t1', 490),
      leaf('t2', 300),
      leaf('t3', 400),
    ]);
    const arcs = layoutSunburst(tree, 'root');
    const merged = arcs.filter((a) => a.merged);
    expect(merged.map((a) => a.id)).toEqual([`A${SMALL_SUFFIX}`]);
    expect(merged[0]!.sizeBytes).toBe(490 + 300 + 400);
    expect(merged[0]!.hasChildren).toBe(true);
    const a = arcs.find((x) => x.id === 'A')!;
    const kids = arcs.filter((x) => x.parentId === 'A');
    expect(kids.reduce((s, k) => s + k.sizeBytes, 0)).toBe(a.sizeBytes);
  });

  it('places the merged node last among its siblings', () => {
    const arcs = layoutSunburst(
      twoBranch([leaf('big', 89_000), leaf('t', 300), leaf('mid', 700)]),
      'root',
    );
    const kids = arcs.filter((a) => a.parentId === 'A').sort((a, b) => a.startAngle - b.startAngle);
    expect(kids[kids.length - 1]!.id).toBe(`A${SMALL_SUFFIX}`);
  });

  it('does not merge a parent whose children are all small', () => {
    const kids = Array.from({ length: 400 }, (_, i) => leaf(`k${i}`, 10));
    const arcs = layoutSunburst(node('root', kids), 'root');
    expect(arcs.some((a) => a.merged)).toBe(false);
    expect(arcs).toHaveLength(401);
  });
});

describe('re-rooting and zoom', () => {
  const tree = node('root', [
    node('A', [leaf('a1', 600), leaf('a2', 300), leaf('a3', 100)]),
    node('B', [leaf('b1', 800), leaf('b2', 200)]),
  ]);

  it('gives the focus the full 2pi at depth 0', () => {
    const arcs = layoutSunburst(tree, 'A');
    const focus = arcs.find((a) => a.depth === 0)!;
    expect(focus.id).toBe('A');
    expect(focus.parentId).toBeNull();
    expect(focus.startAngle).toBe(0);
    expect(span(focus)).toBeCloseTo(TAU, 9);
    expect(arcs.map((a) => a.id).sort()).toEqual(['A', 'a1', 'a2', 'a3']);
    expect(arcs.filter((a) => a.depth === 1).reduce((s, a) => s + span(a), 0)).toBeCloseTo(TAU, 9);
  });

  it('falls back to the root for an unknown focus and returns [] for an empty tree', () => {
    expect(layoutSunburst(tree, 'nope')[0]!.id).toBe('root');
    expect(layoutSunburst(leaf('root', 0), 'root')).toEqual([]);
  });

  it('lays out exactly the merged children across 2pi when focusing <parent>/~small', () => {
    const big = twoBranch([leaf('big', 87_000), leaf('t1', 490), leaf('t2', 300), leaf('t3', 410)]);
    const overview = layoutSunburst(big, 'root');
    const mergedArc = overview.find((a) => a.merged)!;
    const zoomed = layoutSunburst(big, mergedArc.id);
    const focus = zoomed.find((a) => a.depth === 0)!;
    expect(focus.id).toBe(`A${SMALL_SUFFIX}`);
    expect(span(focus)).toBeCloseTo(TAU, 9);
    expect(focus.sizeBytes).toBe(mergedArc.sizeBytes);
    const kids = zoomed.filter((a) => a.depth === 1);
    // t2 = 300/1200 = 25% of the merged node: nothing merges at this scale.
    expect(kids.map((k) => k.id).sort()).toEqual(['t1', 't2', 't3']);
    expect(kids.reduce((s, k) => s + span(k), 0)).toBeCloseTo(TAU, 9);
    expect(kids.reduce((s, k) => s + k.sizeBytes, 0)).toBe(mergedArc.sizeBytes);
  });

  it('re-applies the merge rule relative to the merged focus', () => {
    const kids = [leaf('big', 80_000)];
    for (let i = 0; i < 20; i += 1) kids.push(leaf(`s${i}`, 400)); // each 0.4 deg at root scale
    kids.push(leaf('s-big', 900), leaf('s-tiny', 2)); // 0.9 deg survives; 2 merges again
    const tree2 = twoBranch(kids);
    const overview = layoutSunburst(tree2, 'root');
    const small = overview.find((a) => a.id === `A${SMALL_SUFFIX}`)!;
    expect(small.sizeBytes).toBe(20 * 400 + 2);
    const zoomed = layoutSunburst(tree2, small.id);
    const depth1 = zoomed.filter((a) => a.depth === 1);
    // 2 / 8002 is under 0.5% of the merged node: re-merged into <merged>/~small.
    expect(depth1.filter((a) => a.merged).map((a) => a.id)).toEqual([
      `A${SMALL_SUFFIX}${SMALL_SUFFIX}`,
    ]);
    expect(depth1.filter((a) => !a.merged)).toHaveLength(20);
    expect(depth1.reduce((s, a) => s + span(a), 0)).toBeCloseTo(TAU, 9);
    // And that nested node can be zoomed too.
    const nested = layoutSunburst(tree2, `A${SMALL_SUFFIX}${SMALL_SUFFIX}`);
    expect(nested.find((a) => a.depth === 0)!.sizeBytes).toBe(2);
  });

  it('uses contextId to recover the merged set at the scale it was displayed', () => {
    // Zoomed to A (90 degrees at root scale -> 360 here): a 0.49 degree arc is 1.96 degrees now.
    const t = twoBranch([leaf('big', 89_510), leaf('tiny', 490)]);
    expect(layoutSunburst(t, 'A').some((a) => a.merged)).toBe(false);
    const viaRoot = layoutSunburst(t, `A${SMALL_SUFFIX}`);
    expect(viaRoot.find((a) => a.depth === 0)!.sizeBytes).toBe(490);
    expect(layoutSunburst(t, `A${SMALL_SUFFIX}`, { contextId: 'A' })[0]!.id).toBe('root');
  });

  it('keeps ids identical across re-layouts of identical input', () => {
    const t = twoBranch([leaf('big', 87_000), leaf('t1', 490), leaf('t2', 300), leaf('t3', 1_210)]);
    const a = layoutSunburst(t, 'root').map((x) => x.id);
    const b = layoutSunburst(structuredClone(t), 'root').map((x) => x.id);
    expect(b).toEqual(a);
    const z1 = layoutSunburst(t, `A${SMALL_SUFFIX}`).map((x) => x.id);
    const z2 = layoutSunburst(structuredClone(t), `A${SMALL_SUFFIX}`).map((x) => x.id);
    expect(z2).toEqual(z1);
  });

  it('derives ids from names for nodes without ids', () => {
    const plain: SunburstNode = {
      name: 'r',
      sizeBytes: 0,
      children: [
        { name: 'x', sizeBytes: 5 },
        { name: 'x', sizeBytes: 5 },
      ],
    };
    const ids = layoutSunburst(plain, 'root').map((a) => a.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain('root/x');
  });
});

describe('colour', () => {
  it('matches hue = (150 + 300 * mid / 2pi) mod 360, s 88%, l 58% + 4% per depth', () => {
    expect(arcHsl(0, 0)).toEqual({ h: 150, s: 88, l: 58 });
    const quarter = arcHsl(TAU / 4, 1);
    expect(quarter.h).toBeCloseTo(225, 9);
    expect(quarter.l).toBe(62);
    expect(arcHsl(TAU / 2, 2).h).toBeCloseTo(300, 9);
    expect(arcHsl(TAU / 2, 2).l).toBe(66);
    // wraps past 360: 150 + 300 * 0.9 = 420 -> 60
    expect(arcHsl(0.9 * TAU, 3).h).toBeCloseTo(60, 9);
    expect(arcHsl(0.9 * TAU, 3).l).toBe(70);
  });

  it('caps lightness at 76%', () => {
    expect(arcHsl(1, 4).l).toBe(74);
    expect(arcHsl(1, 5).l).toBe(76);
    expect(arcHsl(1, 9).l).toBe(76);
  });

  it('formats an hsl string and colours arcs by midAngle and depth', () => {
    expect(arcColor(0, 0)).toBe('hsl(150.0, 88%, 58%)');
    const arcs = layoutSunburst(twoBranch([leaf('a1', 50_000), leaf('a2', 40_000)]), 'root');
    for (const a of arcs) expect(a.fill).toBe(arcColor(a.midAngle, a.depth));
  });

  it('exports gradient stop offsets equal to ring radius divided by the gradient radius', () => {
    expect(GRADIENT_RADIUS).toBeCloseTo(233.96007985920002, 8);
    expect(RING_GRADIENT_STOPS).toHaveLength(6);
    RING_GRADIENT_STOPS.forEach((s, d) => {
      expect(s.innerOffset).toBe(RING_RADII[d]!.inner / GRADIENT_RADIUS);
      expect(s.outerOffset).toBe(RING_RADII[d]!.outer / GRADIENT_RADIUS);
    });
    expect(RING_GRADIENT_STOPS[5]!.outerOffset).toBe(1);
    expect(RING_GRADIENT_STOPS[0]!.innerOffset).toBeCloseTo(64 / GRADIENT_RADIUS, 12);
  });
});

describe('performance and imports', () => {
  function bigTree(): SunburstNode {
    // 50 groups x 100 leaves = 5,000 leaves, deterministic sizes.
    let seed = 12345;
    const rnd = (): number => {
      seed = (seed * 1664525 + 1013904223) % 4294967296;
      return seed / 4294967296;
    };
    const groups: SunburstNode[] = [];
    for (let g = 0; g < 50; g += 1) {
      const leaves: SunburstNode[] = [];
      for (let i = 0; i < 100; i += 1)
        leaves.push(leaf(`g${g}-l${i}`, 1 + Math.floor(rnd() * 10_000)));
      groups.push(node(`g${g}`, leaves));
    }
    return node('root', groups);
  }

  // Wall-clock budgets are noisy when the whole suite runs in parallel workers. Warm up, then take
  // the median of several runs so one descheduled run cannot fail the check, and allow headroom on
  // CI, where workers are oversubscribed, and under coverage (test:ci), whose instrumentation
  // slows every line. A real regression (an O(n^2) layout) misses by far more.
  const BUDGET_MS =
    process.env.CI !== undefined || process.env.VITEST_COVERAGE !== undefined ? 150 : 50;
  const RUNS = 7;

  function medianMs(fn: () => void): number {
    fn(); // warm up the JIT
    const samples: number[] = [];
    for (let i = 0; i < RUNS; i += 1) {
      const t0 = performance.now();
      fn();
      samples.push(performance.now() - t0);
    }
    samples.sort((a, b) => a - b);
    return samples[Math.floor(RUNS / 2)]!;
  }

  it('lays out a 5,000-leaf tree in under 50 ms (median of 7)', () => {
    const tree = bigTree();
    expect(layoutSunburst(tree, 'root').length).toBeGreaterThan(50);
    expect(medianMs(() => layoutSunburst(tree, 'root'))).toBeLessThan(BUDGET_MS);
  });

  it('lays out 5,000 unmerged arcs in under 50 ms (median of 7)', () => {
    const tree = bigTree();
    const opts = { minAngleDeg: 0, minFraction: 0 };
    expect(layoutSunburst(tree, 'root', opts).length).toBe(5_051);
    expect(medianMs(() => layoutSunburst(tree, 'root', opts))).toBeLessThan(BUDGET_MS);
  });

  it('imports only d3-hierarchy and d3-shape from d3', () => {
    for (const file of ['layout-sunburst.ts', 'color.ts', 'build-hierarchy.ts']) {
      const src = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
      const d3 = [...src.matchAll(/from\s+'(d3[^']*)'/g)].map((m) => m[1]);
      for (const mod of d3) expect(['d3-hierarchy', 'd3-shape']).toContain(mod);
    }
  });
});
