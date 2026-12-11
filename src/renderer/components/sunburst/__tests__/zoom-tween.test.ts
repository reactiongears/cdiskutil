import { describe, expect, it } from 'vitest';
import { MAX_RINGS, RING_RADII } from '@lib/sunburst/color';
import type { Arc } from '@lib/sunburst/layout-sunburst';
import { easeInOut, planZoom, squeezeInto } from '../zoom-tween';

function arc(id: string, depth: number, start: number, end: number): Arc {
  const radii = RING_RADII[depth] ?? RING_RADII[MAX_RINGS - 1]!;
  return {
    id,
    parentId: null,
    name: id,
    depth,
    startAngle: start,
    endAngle: end,
    midAngle: (start + end) / 2,
    innerRadius: radii.inner,
    outerRadius: radii.outer,
    d: '',
    sizeBytes: 1,
    fill: '',
    merged: false,
    hasChildren: true,
  };
}

const view = (focusId: string, arcs: Arc[]): { focusId: string; byId: Map<string, Arc> } => ({
  focusId,
  byId: new Map(arcs.map((a) => [a.id, a])),
});

describe('zoom tween geometry', () => {
  it('eases from 0 to 1 and is symmetric', () => {
    expect(easeInOut(0)).toBe(0);
    expect(easeInOut(1)).toBe(1);
    expect(easeInOut(0.5)).toBeCloseTo(0.5);
    expect(easeInOut(0.25) + easeInOut(0.75)).toBeCloseTo(1);
  });

  it('squeezes a full-circle focus onto the clicked wedge, shifted out by its depth', () => {
    const wedge = { startAngle: 1, endAngle: 2, depth: 2 };
    const focus = squeezeInto(arc('f', 0, 0, 2 * Math.PI), wedge);
    expect(focus.startAngle).toBeCloseTo(1);
    expect(focus.endAngle).toBeCloseTo(2);
    expect(focus.innerRadius).toBe(RING_RADII[2]?.inner);
    const half = squeezeInto(arc('c', 1, 0, Math.PI), wedge);
    expect(half.endAngle).toBeCloseTo(1.5);
    expect(half.innerRadius).toBe(RING_RADII[3]?.inner);
  });

  it('collapses rings past the outer one onto its edge', () => {
    const g = squeezeInto(arc('deep', 4, 0, 1), { startAngle: 0, endAngle: 1, depth: 4 });
    const edge = RING_RADII[MAX_RINGS - 1]?.outer;
    expect(g.innerRadius).toBe(edge);
    expect(g.outerRadius).toBe(edge);
  });

  it('plans zoom in, zoom out, and a fade when neither focus is in the other view', () => {
    const rootView = view('root', [arc('root', 0, 0, 6), arc('a', 1, 0, 3)]);
    const aView = view('a', [arc('a', 0, 0, 6), arc('a1', 1, 0, 2)]);
    expect(planZoom(rootView, aView).kind).toBe('in');
    expect(planZoom(aView, rootView).kind).toBe('out');
    expect(planZoom(aView, view('zzz', [arc('zzz', 0, 0, 6)])).kind).toBe('fade');
  });
});
