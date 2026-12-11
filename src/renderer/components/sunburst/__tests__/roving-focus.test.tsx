import { Profiler } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { neighbourId, type RovingArc } from '../use-roving-focus';
import { buildFixtureScan } from '../../../ipc/fixtures';
import { useScanStore } from '../../../state/scan-store';
import { useUiStore } from '../../../state/ui-store';
import { Sunburst } from '../sunburst';

const initialUi = useUiStore.getState();
const initialScan = useScanStore.getState();

beforeEach(() => {
  useUiStore.setState(initialUi, true);
  useScanStore.setState(initialScan, true);
  const scan = buildFixtureScan();
  useScanStore.setState({ result: scan, status: 'ready', scannedAt: scan.scannedAt });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('neighbourId', () => {
  // root > a, b, c ; a > a1, a2
  const arcs: RovingArc[] = [
    { id: 'root', parentId: null, depth: 0, startAngle: 0 },
    { id: 'b', parentId: 'root', depth: 1, startAngle: 2 },
    { id: 'a', parentId: 'root', depth: 1, startAngle: 0 },
    { id: 'c', parentId: 'root', depth: 1, startAngle: 4 },
    { id: 'a2', parentId: 'a', depth: 2, startAngle: 1 },
    { id: 'a1', parentId: 'a', depth: 2, startAngle: 0 },
  ];

  it('moves right and left around a ring in angular order, wrapping at the ends', () => {
    expect(neighbourId(arcs, 'a', 'ArrowRight')).toBe('b');
    expect(neighbourId(arcs, 'b', 'ArrowRight')).toBe('c');
    expect(neighbourId(arcs, 'c', 'ArrowRight')).toBe('a');
    expect(neighbourId(arcs, 'a', 'ArrowLeft')).toBe('c');
    expect(neighbourId(arcs, 'b', 'ArrowLeft')).toBe('a');
  });

  it('goes up to the parent and down to the first child', () => {
    expect(neighbourId(arcs, 'a1', 'ArrowUp')).toBe('a');
    expect(neighbourId(arcs, 'a', 'ArrowUp')).toBe('root');
    expect(neighbourId(arcs, 'root', 'ArrowUp')).toBeNull();
    expect(neighbourId(arcs, 'a', 'ArrowDown')).toBe('a1');
    expect(neighbourId(arcs, 'root', 'ArrowDown')).toBe('a');
    expect(neighbourId(arcs, 'c', 'ArrowDown')).toBeNull();
  });

  it('stays put in a ring of one and on unknown ids or keys', () => {
    expect(neighbourId(arcs, 'root', 'ArrowRight')).toBeNull();
    expect(neighbourId(arcs, 'nope', 'ArrowRight')).toBeNull();
    expect(neighbourId(arcs, 'a', 'x')).toBeNull();
  });
});

function topSvg(container: HTMLElement): SVGSVGElement {
  const svgs = container.querySelectorAll<SVGSVGElement>('svg[role="group"]');
  const top = svgs[svgs.length - 1];
  if (top === undefined) throw new Error('no sunburst layer mounted');
  return top;
}

function segments(svg: Element): SVGPathElement[] {
  return [...svg.querySelectorAll<SVGPathElement>('path[data-arc-id]')];
}

function segment(svg: Element, depth: number, index = 0): SVGPathElement {
  const found = segments(svg).filter((el) => el.getAttribute('data-depth') === String(depth))[
    index
  ];
  if (found === undefined) throw new Error(`no segment at depth ${depth}`);
  return found;
}

function id(el: Element | null): string | null {
  return el?.getAttribute('data-arc-id') ?? null;
}

describe('Sunburst roles and names', () => {
  it('the root is a group and the segments are buttons named with size and verdict', () => {
    const { container } = render(<Sunburst />);
    const svg = topSvg(container);
    expect(svg).toHaveAttribute('role', 'group');
    expect(svg.getAttribute('aria-label')).toMatch(/Disk usage map/);
    expect(container.querySelector('svg[role="img"]')).toBeNull();

    const buttons = screen.getAllByRole('button', { name: /,/ });
    expect(buttons.length).toBeGreaterThan(0);
    for (const el of segments(svg)) {
      expect(el).toHaveAttribute('role', 'button');
      expect(el.getAttribute('aria-label')).toMatch(/\d/);
    }
    const scan = useScanStore.getState().result;
    const item = scan?.worktrees[0];
    if (item === undefined) throw new Error('fixture has no worktrees');
    const named = svg.querySelector(`path[data-arc-id="${item.itemId}"]`);
    expect(named?.getAttribute('aria-label')).toContain(`Verdict: ${item.safety.verdict}`);
  });

  it('has exactly one tab stop', () => {
    const { container } = render(<Sunburst />);
    const stops = segments(topSvg(container)).filter((el) => el.getAttribute('tabindex') === '0');
    expect(stops).toHaveLength(1);
    expect(stops[0]?.getAttribute('data-depth')).toBe('0');
  });
});

describe('Sunburst keyboard focus', () => {
  it('arrow keys follow the ring and the parent/child rules, with one tab stop throughout', () => {
    const { container } = render(<Sunburst />);
    const svg = topSvg(container);
    const centre = segment(svg, 0);
    act(() => {
      centre.focus();
    });

    fireEvent.keyDown(centre, { key: 'ArrowDown' });
    const first = document.activeElement;
    expect(first?.getAttribute('data-depth')).toBe('1');
    const firstId = id(first);

    fireEvent.keyDown(first!, { key: 'ArrowRight' });
    const second = document.activeElement;
    expect(second?.getAttribute('data-depth')).toBe('1');
    expect(id(second)).not.toBe(firstId);

    fireEvent.keyDown(second!, { key: 'ArrowLeft' });
    expect(id(document.activeElement)).toBe(firstId);

    fireEvent.keyDown(document.activeElement!, { key: 'ArrowUp' });
    expect(document.activeElement?.getAttribute('data-depth')).toBe('0');

    const stops = segments(svg).filter((el) => el.getAttribute('tabindex') === '0');
    expect(stops).toEqual([document.activeElement]);
  });

  it('Enter zooms, focus lands in the new layer and the old layer is inert until it unmounts', () => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => frames.push(cb));
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
    const { container } = render(<Sunburst />);
    const first = segment(topSvg(container), 1);
    const targetId = id(first);
    act(() => {
      first.focus();
    });

    fireEvent.keyDown(first, { key: 'Enter' });

    expect(useUiStore.getState().zoomRootId).toBe(targetId);
    const layers = container.querySelectorAll('svg[role="group"]');
    expect(layers).toHaveLength(2);
    expect(layers[0]?.parentElement).toHaveAttribute('inert');
    expect(layers[1]?.parentElement).not.toHaveAttribute('inert');
    const active = document.activeElement;
    expect(layers[1]?.contains(active)).toBe(true);
    expect(id(active)).toBe(targetId);
    expect(active?.getAttribute('data-depth')).toBe('0');

    act(() => {
      let at = 0;
      while (frames.length > 0 && at < 100) {
        at += 1;
        frames.shift()?.(at * 100);
      }
    });
    expect(container.querySelectorAll('svg[role="group"]')).toHaveLength(1);
    expect(id(document.activeElement)).toBe(targetId);
  });

  it('Escape zooms out and focus returns to the segment that was left', () => {
    const { container } = render(<Sunburst />);
    const first = segment(topSvg(container), 1);
    const targetId = id(first);
    act(() => {
      first.focus();
    });
    fireEvent.keyDown(first, { key: 'Enter' });
    expect(useUiStore.getState().zoomRootId).toBe(targetId);

    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });

    expect(useUiStore.getState().zoomRootId).toBeNull();
    expect(id(document.activeElement)).toBe(targetId);
  });

  it('a mouse click zooms without moving focus into the new layer', () => {
    const { container } = render(<Sunburst />);
    fireEvent.click(segment(topSvg(container), 1));
    expect(useUiStore.getState().zoomRootId).not.toBeNull();
    expect(document.activeElement).toBe(document.body);
  });
});

describe('Sunburst focus ring and inspection', () => {
  it('focusing a segment inspects it and draws the focus ring on it', () => {
    const { container } = render(<Sunburst />);
    const svg = topSvg(container);
    const item = useScanStore.getState().result?.worktrees[0];
    if (item === undefined) throw new Error('fixture has no worktrees');
    const el = svg.querySelector<SVGPathElement>(`path[data-arc-id="${item.itemId}"]`);
    if (el === null) throw new Error('the first worktree is not drawn in the root layout');

    act(() => {
      el.focus();
    });

    expect(useUiStore.getState().inspectId).toBe(item.itemId);
    const rings = [...svg.querySelectorAll('[data-focus-ring]')];
    expect(rings).toHaveLength(2);
    for (const ring of rings) expect(ring.getAttribute('d')).toBe(el.getAttribute('d'));

    act(() => {
      el.blur();
    });
    expect(useUiStore.getState().inspectId).toBeNull();
    for (const ring of rings) expect(ring.hasAttribute('d')).toBe(false);
  });

  it('moving focus around 100 times causes zero React renders', () => {
    const onRender = vi.fn();
    const { container } = render(
      <Profiler id="sunburst" onRender={onRender}>
        <Sunburst />
      </Profiler>,
    );
    const all = segments(topSvg(container));
    expect(all.length).toBeGreaterThan(1);
    const before = onRender.mock.calls.length;

    for (let i = 0; i < 100; i += 1) {
      act(() => {
        all[i % all.length]?.focus();
      });
    }
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowRight' });

    expect(onRender.mock.calls.length).toBe(before);
  });
});
