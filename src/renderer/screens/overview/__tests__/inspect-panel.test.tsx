import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ScanResult } from '@shared/contracts';
import { ClientProvider } from '../../../ipc/client';
import { createFakeClient, type FakeClient } from '../../../ipc/fake-client';
import { buildFixtureScan } from '../../../ipc/fixtures';
import { useScanStore } from '../../../state/scan-store';
import { useSettingsStore } from '../../../state/settings-store';
import { useUiStore } from '../../../state/ui-store';
import { OverviewScreen } from '../overview-screen';

const initialUi = useUiStore.getState();
const initialScan = useScanStore.getState();
const initialSettings = useSettingsStore.getState();

let client: FakeClient;

beforeEach(() => {
  useUiStore.setState(initialUi, true);
  useScanStore.setState(initialScan, true);
  useSettingsStore.setState(initialSettings, true);
  client = createFakeClient();
});

afterEach(() => {
  client.dispose();
  vi.unstubAllGlobals();
});

function mount(scan: ScanResult = buildFixtureScan()): HTMLElement {
  useScanStore.setState({
    result: scan,
    status: 'ready',
    scannedAt: scan.scannedAt,
    currentLoaded: true,
  });
  return render(
    <ClientProvider client={client}>
      <OverviewScreen />
    </ClientProvider>,
  ).container;
}

function segment(container: HTMLElement, selector: string): SVGPathElement {
  const el = container.querySelector<SVGPathElement>(`svg[role="group"] ${selector}`);
  if (el === null) throw new Error(`no segment matches ${selector}`);
  return el;
}

function details(): HTMLElement {
  return screen.getByRole('region', { name: 'Details' });
}

describe('details panel beside the chart', () => {
  it('shows the grouped legend at the root with nothing hovered', () => {
    mount();
    expect(screen.getByRole('region', { name: 'Legend' })).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Details' })).not.toBeInTheDocument();
  });

  it('hovering a repo lists its worktrees, and leaving brings the legend back', () => {
    const scan = buildFixtureScan();
    const container = mount(scan);
    const repoArc = segment(container, 'path[data-arc-id="repo:signjive"]');

    fireEvent.pointerMove(repoArc);

    const panel = details();
    expect(within(panel).getByText('signjive')).toBeInTheDocument();
    const branches = scan.worktrees
      .filter((item) => item.repo === 'signjive')
      .map((item) => item.branch ?? '');
    expect(branches.length).toBeGreaterThan(1);
    for (const branch of branches) {
      expect(within(panel).getByText(branch)).toBeInTheDocument();
    }
    expect(screen.queryByRole('region', { name: 'Legend' })).not.toBeInTheDocument();

    fireEvent.pointerLeave(segment(container, 'path[data-arc-id="repo:signjive"]').closest('svg')!);
    expect(screen.getByRole('region', { name: 'Legend' })).toBeInTheDocument();
  });

  it('shows the verdict chip for a worktree that has a safety verdict', () => {
    const scan = buildFixtureScan();
    const container = mount(scan);
    const item = scan.worktrees[0]!;

    fireEvent.pointerMove(segment(container, `path[data-arc-id="${item.itemId}"]`));

    // The worktree header carries a verdict label (icon + text), e.g. "Safe to remove".
    expect(
      within(details()).getByText(/Safe to remove|Worth a look|Has unsaved work|Keep/),
    ).toBeTruthy();
  });

  it('falls back to the zoom focus when nothing is hovered', () => {
    const container = mount();
    act(() => {
      useUiStore.getState().setZoomRootId('repo:signjive', 'root');
    });
    const panel = details();
    expect(within(panel).getByText('signjive')).toBeInTheDocument();
    expect(container.querySelector('svg[role="group"]')).not.toBeNull();
  });

  it('clicking a row zooms into that child', () => {
    mount();
    act(() => {
      useUiStore.getState().setZoomRootId('repo:signjive', 'root');
    });
    const rows = within(details()).getAllByRole('button', { name: /Zoom in$/ });
    expect(rows.length).toBeGreaterThan(0);

    fireEvent.click(rows[0]!);

    const zoomed = useUiStore.getState().zoomRootId;
    expect(zoomed).not.toBe('repo:signjive');
    expect(zoomed).toMatch(/^wt:/);
  });

  it('rows for leaves are not buttons', () => {
    const scan = buildFixtureScan();
    mount({ ...scan, worktrees: scan.worktrees.map((item) => ({ ...item, breakdown: [] })) });
    act(() => {
      useUiStore.getState().setZoomRootId('repo:signjive', 'root');
    });

    const panel = details();
    expect(within(panel).queryAllByRole('button')).toHaveLength(0);
    expect(within(panel).getByText('signjive/fix-auth-redirect')).toBeInTheDocument();
  });

  it('ends a long list with a muted "smaller objects…" row that zooms into the slivers', () => {
    const scan = buildFixtureScan();
    const template = scan.worktrees.find((w) => w.repo === 'signjive')!;
    const tiny = Array.from({ length: 40 }, (_, i) => ({
      ...template,
      itemId: `wt:/tiny-${i}` as typeof template.itemId,
      path: `/fixture/tiny-${i}`,
      branch: `tiny-${i}`,
      sizeBytes: 1,
      breakdown: [],
      flags: { ...template.flags, primary: false },
    }));
    mount({ ...scan, worktrees: [...scan.worktrees, ...tiny] });
    act(() => {
      useUiStore.getState().setZoomRootId('repo:signjive', 'root');
    });

    const row = within(details()).getByRole('button', { name: /smaller objects…/ });
    fireEvent.click(row);

    expect(useUiStore.getState().zoomRootId).toBe('repo:signjive/~small');
  });
});
