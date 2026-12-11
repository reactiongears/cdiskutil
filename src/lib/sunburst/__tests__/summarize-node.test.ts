import { describe, expect, it } from 'vitest';
import type { SunburstNode } from '../build-hierarchy';
import { layoutSunburst, summarizeNode } from '../layout-sunburst';

const tree: SunburstNode = {
  id: 'root',
  name: 'root',
  sizeBytes: 0,
  children: [
    {
      id: 'a',
      name: 'a',
      sizeBytes: 0,
      children: [
        { id: 'a1', name: 'a1', sizeBytes: 600 },
        {
          id: 'a2',
          name: 'a2',
          sizeBytes: 300,
          children: [{ id: 'a2x', name: 'a2x', sizeBytes: 300 }],
        },
        ...Array.from({ length: 10 }, (_, i) => ({ id: `t${i}`, name: `t${i}`, sizeBytes: 1 })),
      ],
    },
    { id: 'b', name: 'b', sizeBytes: 1000 },
  ],
};

describe('summarizeNode', () => {
  it('lists children biggest first and folds slivers into one smaller-objects entry', () => {
    const summary = summarizeNode(tree, 'a', 'root');
    expect(summary?.children.map((c) => c.id)).toEqual(['a1', 'a2']);
    expect(summary?.children[1]?.hasChildren).toBe(true);
    expect(summary?.children[0]?.hasChildren).toBe(false);
    expect(summary?.smaller).toEqual({ id: 'a/~small', count: 10, sizeBytes: 10 });
  });

  it('merges exactly the slivers the chart merges', () => {
    const arcs = layoutSunburst(tree, 'root');
    const summary = summarizeNode(tree, 'a', 'root');
    const merged = arcs.find((arc) => arc.id === 'a/~small');
    expect(merged?.sizeBytes).toBe(summary?.smaller?.sizeBytes);
  });

  it('describes a leaf and an unknown node', () => {
    expect(summarizeNode(tree, 'b', 'root')?.children).toEqual([]);
    expect(summarizeNode(tree, 'nope', 'root')).toBeNull();
  });

  it('describes a merged node by its slivers', () => {
    const summary = summarizeNode(tree, 'a/~small', 'root');
    expect(summary?.children).toHaveLength(10);
  });
});
