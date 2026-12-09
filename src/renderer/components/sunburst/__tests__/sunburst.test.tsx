import { Profiler } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ItemId, ScanResult } from '@shared/contracts';
import { RING_GRADIENT_STOPS } from '@lib/sunburst/color';
import { layoutSunburst } from '@lib/sunburst/layout-sunburst';
import { buildFixtureScan } from '../../../ipc/fixtures';
import { useScanStore } from '../../../state/scan-store';
import { useUiStore } from '../../../state/ui-store';
import { Sunburst } from '../sunburst';

vi.mock('@lib/sunburst/layout-sunburst', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@lib/sunburst/layout-sunburst')>();
  return { ...actual, layoutSunburst: vi.fn(actual.layoutSunburst) };
});

const initialUi = useUiStore.getState();
const initialScan = useScanStore.getState();

beforeEach(() => {
  useUiStore.setState(initialUi, true);
  useScanStore.setState(initialScan, true);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.mocked(layoutSunburst).mockClear();
});

/** The fixture plus a few dozen 1-byte worktrees in one repo, so they merge into "smaller objects…". */
function scanWithTinyItems(count: number): ScanResult {
  const base = buildFixtureScan();
  const template = base.worktrees.find((w) => w.repo === 'signjive') ?? base.worktrees[0];
  if (template === undefined) throw new Error('fixture has no worktrees');
  const tiny = Array.from({ length: count }, (_, i) => ({
    ...template,
    itemId: `wt:/tiny-${i}` as ItemId,
    path: `/fixture/tiny-${i}`,
    branch: `tiny-${i}`,
    sizeBytes: 1,
    breakdown: [],
  }));
  return { ...base, worktrees: [...base.worktrees, ...tiny] };
}

function loadScan(scan: ScanResult = buildFixtureScan()): void {
  useScanStore.setState({ result: scan, status: 'ready', scannedAt: scan.scannedAt });
}

function stubMatchMedia(matches: boolean): void {
  vi.stubGlobal(
    'matchMedia',
    vi.fn((query: string) => ({
      matches,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  );
}

/** The newest (top) layer's svg; earlier layers are aria-hidden while they fade out. */
function topSvg(container: HTMLElement): SVGSVGElement {
  const svgs = container.querySelectorAll<SVGSVGElement>('svg[role="img"]');
  const top = svgs[svgs.length - 1];
  if (top === undefined) throw new Error('no sunburst layer mounted');
  return top;
}

function arcs(container: HTMLElement, depth: number): SVGPathElement[] {
  return [...topSvg(container).querySelectorAll<SVGPathElement>(`path[data-depth="${depth}"]`)];
}

function region(): HTMLElement {
  return screen.getByRole('region', { name: 'Disk usage map' });
}

describe('Sunburst zoom and keys', () => {
  it('clicking a segment sets zoomRootId and re-lays out from that node', () => {
    loadScan();
    const { container } = render(<Sunburst />);
    const [child] = arcs(container, 1);
    const id = child?.getAttribute('data-arc-id');
    expect(id).toBeTruthy();

    fireEvent.click(child!);

    expect(useUiStore.getState().zoomRootId).toBe(id);
    expect(
      topSvg(container).querySelector('path[data-depth="0"]')?.getAttribute('data-arc-id'),
    ).toBe(id);
  });

  it('Escape, Backspace and the Zoom out button return to the parent', () => {
    loadScan();
    const { container } = render(<Sunburst />);
    fireEvent.click(arcs(container, 1)[0]!);
    expect(useUiStore.getState().zoomRootId).not.toBeNull();

    fireEvent.keyDown(region(), { key: 'Escape' });
    expect(useUiStore.getState().zoomRootId).toBeNull();

    fireEvent.click(arcs(container, 1)[0]!);
    fireEvent.keyDown(region(), { key: 'Backspace' });
    expect(useUiStore.getState().zoomRootId).toBeNull();

    fireEvent.click(arcs(container, 1)[0]!);
    fireEvent.click(screen.getByRole('button', { name: 'Zoom out' }));
    expect(useUiStore.getState().zoomRootId).toBeNull();
    expect(screen.queryByRole('button', { name: 'Zoom out' })).not.toBeInTheDocument();
  });

  it('clicking the centre zooms out one level', () => {
    loadScan();
    const { container } = render(<Sunburst />);
    fireEvent.click(arcs(container, 1)[0]!);
    const centre = topSvg(container).querySelector('[data-center]');
    expect(centre).not.toBeNull();
    fireEvent.click(centre!);
    expect(useUiStore.getState().zoomRootId).toBeNull();
  });

  it('clicking smaller objects… shows its merged children', () => {
    loadScan(scanWithTinyItems(40));
    const { container } = render(<Sunburst />);
    // The tiny worktrees share the signjive repo, so that repo's merged node holds them.
    const merged = topSvg(container).querySelector<SVGPathElement>(
      'path[data-arc-id^="repo:"][data-arc-id$="/~small"]',
    );
    expect(merged).not.toBeNull();
    const id = merged!.getAttribute('data-arc-id')!;

    fireEvent.click(merged!);

    expect(useUiStore.getState().zoomRootId).toBe(id);
    expect(
      topSvg(container).querySelector('path[data-depth="0"]')?.getAttribute('data-arc-id'),
    ).toBe(id);
    expect(topSvg(container).querySelector('path[data-arc-id="wt:/tiny-0"]')).not.toBeNull();
  });

  it('Backspace typed in the chat input leaves zoomRootId unchanged', () => {
    loadScan();
    const { container } = render(
      <>
        <input aria-label="Chat input" />
        <Sunburst />
      </>,
    );
    fireEvent.click(arcs(container, 1)[0]!);
    const zoomed = useUiStore.getState().zoomRootId;
    expect(zoomed).not.toBeNull();

    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Chat input' }), { key: 'Backspace' });
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Chat input' }), { key: 'Escape' });

    expect(useUiStore.getState().zoomRootId).toBe(zoomed);
  });
});

describe('Sunburst hover', () => {
  it('hovering 100 segments causes zero React renders', () => {
    loadScan();
    const onRender = vi.fn();
    const { container } = render(
      <Profiler id="sunburst" onRender={onRender}>
        <Sunburst />
      </Profiler>,
    );
    const paths = [...topSvg(container).querySelectorAll<SVGPathElement>('path[data-arc-id]')];
    expect(paths.length).toBeGreaterThan(0);
    const before = onRender.mock.calls.length;

    for (let i = 0; i < 100; i += 1) {
      fireEvent.pointerMove(paths[i % paths.length]!);
    }

    expect(onRender.mock.calls.length).toBe(before);
  });

  it('the tooltip names the path, size and verdict label of the hovered item', () => {
    const scan = buildFixtureScan();
    loadScan(scan);
    const { container } = render(<Sunburst />);
    const item = scan.worktrees[0];
    expect(item).toBeDefined();
    const path = topSvg(container).querySelector<SVGPathElement>(
      `path[data-arc-id="${item!.itemId}"]`,
    );
    if (path === null) throw new Error('the first worktree is not drawn in the root layout');

    fireEvent.pointerMove(path);

    const tip = screen.getByRole('tooltip');
    expect(tip).toHaveTextContent(item!.safety.verdict);
    expect(tip.textContent).toMatch(/\d/);
  });
});

describe('Sunburst crossfade', () => {
  it('keeps two layers for 250 ms, then unmounts the old one', () => {
    vi.useFakeTimers();
    loadScan();
    const { container } = render(<Sunburst />);
    expect(container.querySelectorAll('svg[role="img"]')).toHaveLength(1);

    fireEvent.click(arcs(container, 1)[0]!);
    expect(container.querySelectorAll('svg[role="img"]')).toHaveLength(2);

    act(() => {
      vi.advanceTimersByTime(249);
    });
    expect(container.querySelectorAll('svg[role="img"]')).toHaveLength(2);

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(container.querySelectorAll('svg[role="img"]')).toHaveLength(1);
  });

  it('an interrupted zoom never mounts more than two layers', () => {
    vi.useFakeTimers();
    loadScan();
    const { container } = render(<Sunburst />);

    for (let step = 0; step < 3; step += 1) {
      fireEvent.click(arcs(container, 1)[0]!);
      expect(container.querySelectorAll('svg[role="img"]').length).toBeLessThanOrEqual(2);
    }
    act(() => {
      vi.advanceTimersByTime(250);
    });
    expect(container.querySelectorAll('svg[role="img"]')).toHaveLength(1);
  });

  it('applies no transition class under prefers-reduced-motion', () => {
    vi.useFakeTimers();
    stubMatchMedia(true);
    loadScan();
    const { container } = render(<Sunburst />);

    fireEvent.click(arcs(container, 1)[0]!);

    const svgs = container.querySelectorAll('svg[role="img"]');
    expect(svgs).toHaveLength(1);
    expect(svgs[0]!.getAttribute('class')).not.toMatch(/fade/i);
  });
});

describe('Sunburst shading', () => {
  it('defines one ring gradient with a stop pair per ring, offsets from the ring radius', () => {
    loadScan();
    const { container } = render(<Sunburst />);
    const svg = topSvg(container);

    expect(svg.querySelectorAll('defs')).toHaveLength(1);
    const radial = svg.querySelectorAll('radialGradient');
    expect(radial).toHaveLength(1);
    const stops = [...radial[0]!.querySelectorAll('stop')];
    expect(stops).toHaveLength(RING_GRADIENT_STOPS.length * 2);
    RING_GRADIENT_STOPS.forEach((ring, i) => {
      expect(Number(stops[i * 2]!.getAttribute('offset'))).toBeCloseTo(ring.innerOffset, 10);
      expect(Number(stops[i * 2 + 1]!.getAttribute('offset'))).toBeCloseTo(ring.outerOffset, 10);
    });
  });

  it('has a sheen layer and both overlays are pointer-events:none', () => {
    loadScan();
    const { container } = render(<Sunburst />);
    const svg = topSvg(container);

    expect(svg.querySelectorAll('linearGradient')).toHaveLength(1);
    const overlays = svg.querySelectorAll('circle[pointer-events="none"]');
    expect(overlays).toHaveLength(2);
    const fills = [...overlays].map((el) => el.getAttribute('fill') ?? '');
    expect(fills.some((f) => f.includes('-ring'))).toBe(true);
    expect(fills.some((f) => f.includes('-sheen'))).toBe(true);
  });
});

describe('Sunburst streaming', () => {
  it('lays out at most once per animation frame during a burst of partial results', () => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      frames.push(cb);
      return frames.length;
    });
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
    const scan = buildFixtureScan();
    loadScan(scan);
    render(<Sunburst />);
    const baseline = vi.mocked(layoutSunburst).mock.calls.length;

    act(() => {
      for (let i = 0; i < 20; i += 1) {
        useScanStore.setState({ result: { ...scan, scannedAt: scan.scannedAt + i + 1 } });
      }
    });
    expect(frames).toHaveLength(1);

    act(() => {
      const pending = frames.splice(0);
      for (const cb of pending) cb(0);
    });

    expect(vi.mocked(layoutSunburst).mock.calls.length - baseline).toBe(1);
  });
});
