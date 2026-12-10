import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ScanProgress } from '@shared/contracts';
import { ClientProvider } from '../../../ipc/client';
import { createFakeClient, type FakeClient } from '../../../ipc/fake-client';
import { buildFixtureScan } from '../../../ipc/fixtures';
import { useScanStore } from '../../../state/scan-store';
import { useSettingsStore } from '../../../state/settings-store';
import { useUiStore } from '../../../state/ui-store';
import { OverviewScreen } from '../overview-screen';
import { ScanningState } from '../overview-states';

const initialUi = useUiStore.getState();
const initialScan = useScanStore.getState();
const initialSettings = useSettingsStore.getState();

const PATH = '/Users/mike/Documents/_dev/a-long-project-name/.claude/worktrees/feature-branch';

let client: FakeClient;

beforeEach(() => {
  useUiStore.setState(initialUi, true);
  useScanStore.setState(initialScan, true);
  useSettingsStore.setState(initialSettings, true);
  client = createFakeClient();
});

afterEach(() => {
  client.dispose();
});

function progress(patch: Partial<ScanProgress> = {}): ScanProgress {
  return { phase: 'discover', repos: 0, worktrees: 0, bytes: 0, currentPath: null, ...patch };
}

function scanning(patch: Partial<ScanProgress> | null): void {
  useScanStore.setState({ status: 'running', progress: patch === null ? null : progress(patch) });
}

function update(patch: Partial<ScanProgress>): void {
  act(() => {
    useScanStore.getState().setProgress(progress(patch));
  });
}

/** The circle whose dash offset shows the percent (the only one that carries the variable). */
function filledArc(container: HTMLElement): SVGCircleElement | undefined {
  return [...container.querySelectorAll('circle')].find(
    (circle) => circle.style.getPropertyValue('--scan-percent') !== '',
  );
}

describe('ScanningState', () => {
  it('shows a turning ring and "Starting scan…" before the first progress event', () => {
    scanning(null);
    const { container } = render(<ScanningState />);

    expect(screen.getByRole('status')).toHaveTextContent('Starting scan…');
    expect(screen.queryByText(/%/)).not.toBeInTheDocument();
    expect(filledArc(container)).toBeUndefined(); // nothing to fill yet
    expect(container.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
    expect(container).not.toHaveTextContent(/repo|worktree/);
  });

  it('shows the percent, the phase, what was found and the folder being read', () => {
    scanning({
      phase: 'size',
      repos: 7,
      worktrees: 23,
      bytes: 3_200_000_000,
      currentPath: PATH,
      done: 10,
      total: 23,
    });
    const { container } = render(<ScanningState />);

    expect(screen.getByText('58%')).toBeInTheDocument(); // 35 + 55 * 10 / 23
    expect(screen.getByRole('status')).toHaveTextContent('Measuring sizes');
    expect(screen.getByText('7 repos · 23 worktrees · 3.2 GB')).toBeInTheDocument();
    const path = screen.getByText(PATH);
    expect(path.parentElement).toHaveAttribute('title', PATH);
    expect(filledArc(container)?.style.getPropertyValue('--scan-percent')).toBe('58');
  });

  it('shows 0 counts while discovering and singular nouns for one', () => {
    scanning({ phase: 'discover' });
    render(<ScanningState />);
    expect(screen.getByText('Finding repositories')).toBeInTheDocument();
    expect(screen.getByText('0%')).toBeInTheDocument();
    expect(screen.getByText('0 repos · 0 worktrees · 0 B')).toBeInTheDocument();

    update({ phase: 'git', repos: 1, worktrees: 1, done: 0, total: 1 });
    expect(screen.getByText('1 repo · 1 worktree · 0 B')).toBeInTheDocument();
    expect(screen.getByText('5%')).toBeInTheDocument();
  });

  it('follows the store as the scan advances, keeping the same ring', () => {
    scanning({ phase: 'git', repos: 4, done: 1, total: 4 });
    const { container } = render(<ScanningState />);
    const arc = filledArc(container);
    expect(screen.getByText('12%')).toBeInTheDocument(); // 5 + 30 * 1 / 4 = 12.5

    update({ phase: 'git', repos: 4, worktrees: 9, done: 4, total: 4, currentPath: PATH });
    expect(screen.getByText('35%')).toBeInTheDocument();
    expect(screen.getByText('Reading git state')).toBeInTheDocument();
    expect(screen.getByText(PATH)).toBeInTheDocument();
    expect(filledArc(container)).toBe(arc);
    expect(arc?.style.getPropertyValue('--scan-percent')).toBe('35');

    update({ phase: 'docker', repos: 4, worktrees: 9, bytes: 5_000_000, currentPath: null });
    expect(screen.getByText('90%')).toBeInTheDocument();
    expect(screen.getByText('Checking Docker')).toBeInTheDocument();
    expect(screen.queryByText(PATH)).not.toBeInTheDocument();
  });

  it('announces phase changes only; counts and path update outside the live region', () => {
    scanning({ phase: 'size', repos: 3, worktrees: 8, done: 1, total: 8 });
    render(<ScanningState />);

    const live = screen.getByRole('status');
    expect(live).toHaveAttribute('aria-live', 'polite');
    const observer = new MutationObserver(() => undefined);
    observer.observe(live, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
    });

    update({
      phase: 'size',
      repos: 3,
      worktrees: 8,
      bytes: 900,
      done: 2,
      total: 8,
      currentPath: PATH,
    });
    expect(observer.takeRecords()).toHaveLength(0);

    update({ phase: 'docker', repos: 3, worktrees: 8, bytes: 900 });
    expect(live).toHaveTextContent('Checking Docker');
    expect(observer.takeRecords().length).toBeGreaterThan(0);
    observer.disconnect();
  });
});

describe('Overview while the first scan runs', () => {
  function mount(): void {
    render(
      <ClientProvider client={client}>
        <OverviewScreen />
      </ClientProvider>,
    );
  }

  it('replaces the old waiting line with the scan card', () => {
    useScanStore.setState({ result: null, currentLoaded: true });
    scanning({ phase: 'git', repos: 10, worktrees: 3, done: 5, total: 10, currentPath: PATH });
    mount();

    expect(screen.getByRole('heading', { level: 1, name: 'Overview' })).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Reading git state');
    expect(screen.getByText('20%')).toBeInTheDocument();
    expect(screen.getByText('10 repos · 3 worktrees · 0 B')).toBeInTheDocument();
    expect(screen.queryByText('Scanning your dev folders…')).not.toBeInTheDocument();
  });

  it('shows the starting state when a scan was just requested', () => {
    useScanStore.setState({ result: null, currentLoaded: true });
    scanning(null);
    mount();
    expect(screen.getByRole('status')).toHaveTextContent('Starting scan…');
  });

  it('also covers a partial result that has no items yet', () => {
    const partial = { ...buildFixtureScan(), final: false, worktrees: [], dockerItems: [] };
    useScanStore.setState({ result: partial, currentLoaded: true });
    scanning({ phase: 'size', repos: 2, worktrees: 0, done: 0, total: 0 });
    mount();
    expect(screen.getByRole('status')).toHaveTextContent('Measuring sizes');
    expect(screen.getByText('35%')).toBeInTheDocument();
  });
});
