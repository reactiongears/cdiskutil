import type { ReactNode } from 'react';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ScanProgress } from '@shared/contracts';
import { ClientProvider } from '../../ipc/client';
import { createFakeClient, type FakeClient } from '../../ipc/fake-client';
import { useScanStore } from '../../state/scan-store';
import { useUiStore } from '../../state/ui-store';
import { AppHeader } from '../app-header';

const initialUi = useUiStore.getState();
const initialScan = useScanStore.getState();

let client: FakeClient;

beforeEach(() => {
  useUiStore.setState(initialUi, true);
  useScanStore.setState(initialScan, true);
  client = createFakeClient();
});

afterEach(() => {
  client.dispose();
});

function withClient(ui: ReactNode): ReactNode {
  return <ClientProvider client={client}>{ui}</ClientProvider>;
}

function progress(patch: Partial<ScanProgress> = {}): ScanProgress {
  return { phase: 'discover', repos: 0, worktrees: 0, bytes: 0, currentPath: null, ...patch };
}

function scanning(patch: Partial<ScanProgress> | null): void {
  useScanStore.setState({ status: 'running', progress: patch === null ? null : progress(patch) });
}

/** The whole status line: the announced phase plus the counts after it. */
function statusLine(): HTMLElement {
  const line = screen.getByRole('status').parentElement;
  if (line === null) throw new Error('the phase has no line around it');
  return line;
}

function bar(): HTMLElement {
  return screen.getByRole('progressbar', { name: 'Scan progress' });
}

describe('AppHeader while scanning', () => {
  it('shows the phase, units done, bytes found and percent, with a matching bar', () => {
    scanning({
      phase: 'size',
      repos: 7,
      worktrees: 40,
      bytes: 3_200_000_000,
      currentPath: '/Users/mike/dev/app',
      done: 10,
      total: 40,
    });
    render(withClient(<AppHeader />));

    expect(statusLine()).toHaveTextContent('Measuring sizes · 10 of 40 · 3.2 GB · 48%');
    expect(bar()).toHaveAttribute('aria-valuenow', '48');
    expect(bar()).toHaveAttribute('aria-valuemin', '0');
    expect(bar()).toHaveAttribute('aria-valuemax', '100');
    // The stylesheet turns this variable into the bar's width.
    expect((bar().firstElementChild as HTMLElement).style.getPropertyValue('--scan-percent')).toBe(
      '48',
    );
  });

  it('keeps a Cancel scan button enabled and replaces the freshness line', () => {
    useScanStore.setState({ scannedAt: Date.now() - 60_000 });
    scanning({ phase: 'git', repos: 4, done: 1, total: 4 });
    render(withClient(<AppHeader />));

    expect(screen.getByRole('button', { name: 'Cancel scan' })).toBeEnabled();
    expect(screen.queryByText(/Scanned/)).not.toBeInTheDocument();
    expect(screen.queryByText('Not scanned yet')).not.toBeInTheDocument();
    // The spinner is decoration, not content.
    expect(screen.getByRole('banner').querySelector('span[aria-hidden="true"]')).not.toBeNull();
  });

  it('Cancel scan calls scan:cancel once and then shows Cancelling… as disabled', async () => {
    const user = userEvent.setup();
    const scanCancel = vi.spyOn(client, 'scanCancel');
    scanning({ phase: 'git', repos: 4, done: 1, total: 4 });
    render(withClient(<AppHeader />));

    await user.click(screen.getByRole('button', { name: 'Cancel scan' }));
    expect(scanCancel).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Cancelling…' })).toBeDisabled();
  });

  it('counts repos in the git phase and leaves out what is not known yet', () => {
    scanning({ phase: 'git', repos: 40, worktrees: 12, done: 12, total: 40 });
    render(withClient(<AppHeader />));
    // No bytes yet, so no size in the line.
    expect(statusLine()).toHaveTextContent(/^Reading git state · 12 of 40 · 14%$/);
  });

  it.each<[string, Partial<ScanProgress>, string]>([
    ['discover has no unit count or bytes', { phase: 'discover' }, 'Finding repositories · 0%'],
    [
      'docker has bytes but no unit count',
      { phase: 'docker', repos: 2, worktrees: 5, bytes: 1_500_000 },
      'Checking Docker · 1.5 MB · 90%',
    ],
    [
      'an empty phase has nothing to count',
      { phase: 'size', repos: 0, done: 0, total: 0 },
      'Measuring sizes · 35%',
    ],
  ])('omits the parts that are unknown: %s', (_name, patch, expected) => {
    scanning(patch);
    render(withClient(<AppHeader />));
    expect(statusLine()).toHaveTextContent(new RegExp(`^${expected}$`));
  });

  it('says the scan is starting before the first progress event', () => {
    scanning(null);
    render(withClient(<AppHeader />));

    expect(statusLine()).toHaveTextContent(/^Starting scan…$/);
    expect(screen.getByRole('button', { name: 'Cancel scan' })).toBeEnabled();
    expect(bar()).toHaveAttribute('aria-valuenow', '0');
  });

  it('updates the same bar in place as progress arrives', () => {
    scanning({ phase: 'git', repos: 10, done: 0, total: 10 });
    render(withClient(<AppHeader />));
    const first = bar();
    expect(first).toHaveAttribute('aria-valuenow', '5');

    act(() => {
      useScanStore
        .getState()
        .setProgress(progress({ phase: 'git', repos: 10, worktrees: 6, done: 10, total: 10 }));
    });
    expect(bar()).toBe(first);
    expect(first).toHaveAttribute('aria-valuenow', '35');
    expect(statusLine()).toHaveTextContent('Reading git state · 10 of 10 · 35%');

    act(() => {
      useScanStore.getState().setProgress(
        progress({
          phase: 'size',
          repos: 10,
          worktrees: 6,
          bytes: 900,
          done: 3,
          total: 6,
        }),
      );
    });
    expect(first).toHaveAttribute('aria-valuenow', '62');
    expect(statusLine()).toHaveTextContent('Measuring sizes · 3 of 6 · 900 B · 62%');
  });

  it('announces phase changes only; counts update outside the live region', () => {
    scanning({ phase: 'size', repos: 7, worktrees: 40, bytes: 1000, done: 1, total: 40 });
    render(withClient(<AppHeader />));

    const live = screen.getByRole('status');
    expect(live).toHaveAttribute('aria-live', 'polite');
    expect(live).toHaveTextContent('Measuring sizes');
    const observer = new MutationObserver(() => undefined);
    observer.observe(live, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
    });

    for (const done of [2, 3, 4]) {
      act(() => {
        useScanStore.getState().setProgress(
          progress({
            phase: 'size',
            repos: 7,
            worktrees: 40,
            bytes: done * 1000,
            done,
            total: 40,
          }),
        );
      });
    }
    expect(observer.takeRecords()).toHaveLength(0);
    expect(statusLine()).toHaveTextContent('Measuring sizes · 4 of 40 · 4.0 KB · 40%');

    act(() => {
      useScanStore.getState().setProgress(progress({ phase: 'docker', repos: 7, worktrees: 40 }));
    });
    expect(live).toHaveTextContent('Checking Docker');
    expect(observer.takeRecords().length).toBeGreaterThan(0);
    observer.disconnect();
  });

  it('goes back to the freshness line, with no bar, when the scan ends', () => {
    scanning({ phase: 'size', repos: 1, worktrees: 1, done: 0, total: 1 });
    render(withClient(<AppHeader />));
    expect(bar()).toBeInTheDocument();

    act(() => {
      useScanStore.setState({ status: 'ready', progress: null, scannedAt: Date.now() });
    });
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(screen.getByText(/^Scanned just now/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Rescan' })).toBeEnabled();
  });
});
