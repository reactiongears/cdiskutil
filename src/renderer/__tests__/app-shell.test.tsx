import type { ReactNode } from 'react';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ScanProgress } from '@shared/contracts';
import { middleEllipsis } from '@lib/format/format';
import indexHtml from '../index.html?raw';
import { App } from '../app';
import { AppHeader } from '../components/app-header';
import { ChatDock } from '../components/chat/chat-dock';
import { IpcErrorStates } from '../components/ipc-error-states';
import { NoticeBanner } from '../components/notice-banner';
import {
  CANCELLED_NOTICE,
  OVERLAY_PATH_MAX_CHARS,
  ScanProgressOverlay,
} from '../components/scan-progress-overlay';
import { Sidebar } from '../components/sidebar';
import { StatusMessage } from '../components/status-message';
import { ClientProvider } from '../ipc/client';
import { createFakeClient, type FakeClient } from '../ipc/fake-client';
import { buildFixtureScan } from '../ipc/fixtures';
import { useScanStore } from '../state/scan-store';
import { useSettingsStore } from '../state/settings-store';
import { useUiStore } from '../state/ui-store';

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
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function withClient(ui: ReactNode): ReactNode {
  return <ClientProvider client={client}>{ui}</ClientProvider>;
}

function progress(patch: Partial<ScanProgress> = {}): ScanProgress {
  return {
    phase: 'discover',
    repos: 0,
    worktrees: 0,
    bytes: 0,
    currentPath: null,
    ...patch,
  };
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

describe('App shell', () => {
  it('never remounts the chat panel when the route changes', async () => {
    const user = userEvent.setup();
    render(withClient(<App />));
    const chat = screen.getByRole('complementary', { name: 'Ask Claude' });

    for (const name of [/Worktrees/, /Docker/, /Cleanup queue/, /Settings/, /Overview/]) {
      await user.click(screen.getByRole('button', { name }));
    }

    expect(screen.getByRole('complementary', { name: 'Ask Claude' })).toBe(chat);
    expect(chat.isConnected).toBe(true);
    // The launch auto-scan settles before the test ends.
    await waitFor(() => {
      expect(useScanStore.getState().status).toBe('ready');
    });
  });

  it('renders each route in the main region and marks the current nav item', async () => {
    const user = userEvent.setup();
    render(withClient(<App />));

    await user.click(screen.getByRole('button', { name: /Docker/ }));
    expect(screen.getByRole('heading', { level: 1, name: 'Docker' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Docker/ })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('button', { name: /Overview/ })).not.toHaveAttribute('aria-current');

    await user.click(screen.getByRole('button', { name: /Settings/ }));
    expect(screen.getByRole('heading', { level: 1, name: 'Settings' })).toBeInTheDocument();
    expect(useUiStore.getState().route).toBe('settings');
    await waitFor(() => {
      expect(useScanStore.getState().status).toBe('ready');
    });
  });

  it('has no inline styles or scripts in index.html', () => {
    const doc = new DOMParser().parseFromString(indexHtml, 'text/html');
    expect(doc.querySelectorAll('style')).toHaveLength(0);
    expect(doc.querySelectorAll('[style]')).toHaveLength(0);
    expect(doc.querySelectorAll('script:not([src])')).toHaveLength(0);
  });
});

describe('Sidebar', () => {
  it('shows scan and queue counts and drives uiStore.route', async () => {
    const user = userEvent.setup();
    const scan = buildFixtureScan();
    useScanStore.setState({ result: scan, status: 'ready', scannedAt: scan.scannedAt });
    useUiStore
      .getState()
      .addToQueue([{ itemId: 'wt:/a', label: 'a', sizeBytes: 1, override: false }]);
    render(<Sidebar />);

    const nav = screen.getByRole('navigation', { name: 'Sections' });
    expect(
      within(nav).getByRole('button', { name: `Worktrees ${scan.worktrees.length}` }),
    ).toBeVisible();
    expect(
      within(nav).getByRole('button', { name: `Docker ${scan.dockerItems.length}` }),
    ).toBeVisible();
    await user.click(within(nav).getByRole('button', { name: 'Cleanup queue 1' }));
    expect(useUiStore.getState().route).toBe('queue');
    await user.click(within(nav).getByRole('button', { name: 'Settings' }));
    expect(useUiStore.getState().route).toBe('settings');
  });
});

describe('AppHeader freshness', () => {
  const HOUR = 3_600_000;
  const T0 = Date.UTC(2026, 11, 9, 12, 0, 0);

  it('shows the age and time left, then the out-of-date badge at 24 h', () => {
    vi.useFakeTimers({ now: T0 });
    useScanStore.setState({ status: 'ready', scannedAt: T0 - 3 * HOUR });
    render(withClient(<AppHeader />));

    expect(screen.getByText('Scanned 3 h ago · fresh for 21 h')).toBeInTheDocument();
    expect(screen.queryByText('Out of date — Rescan')).not.toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(21 * HOUR - 60_000);
    });
    expect(screen.getByText('Scanned 23 h ago · fresh for 1 min')).toBeInTheDocument();
    expect(screen.queryByText('Out of date — Rescan')).not.toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(screen.getByText('Out of date — Rescan')).toBeInTheDocument();
  });

  it('never rescans by itself at expiry', () => {
    vi.useFakeTimers({ now: T0 });
    const scanStart = vi.spyOn(client, 'scanStart');
    useScanStore.setState({ status: 'ready', scannedAt: T0 - 23 * HOUR });
    render(withClient(<AppHeader />));
    act(() => {
      vi.advanceTimersByTime(3 * HOUR);
    });
    expect(screen.getByText('Out of date — Rescan')).toBeInTheDocument();
    expect(scanStart).not.toHaveBeenCalled();
  });

  it('Rescan forces a scan and shows the running state', async () => {
    const user = userEvent.setup();
    const scanStart = vi
      .spyOn(client, 'scanStart')
      .mockResolvedValue({ ok: true, value: { status: 'started' } });
    useScanStore.setState({ status: 'ready', scannedAt: Date.now() });
    render(withClient(<AppHeader />));

    await user.click(screen.getByRole('button', { name: 'Rescan' }));
    expect(scanStart).toHaveBeenCalledWith({ force: true });
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Scanning…' })).toBeDisabled();
    });
  });

  it('says so when nothing has been scanned', () => {
    render(withClient(<AppHeader />));
    expect(screen.getByText('Not scanned yet')).toBeInTheDocument();
  });
});

describe('Chat dock', () => {
  it('stays docked at wide widths', () => {
    stubMatchMedia(false);
    render(withClient(<ChatDock />));
    expect(screen.queryByRole('button', { name: 'Ask Claude' })).not.toBeInTheDocument();
    expect(screen.getByRole('complementary', { name: 'Ask Claude' })).toBeVisible();
  });

  it('collapses to a toggle below 1100 px and keeps the panel mounted', async () => {
    const user = userEvent.setup();
    stubMatchMedia(true);
    render(withClient(<ChatDock />));

    const toggle = screen.getByRole('button', { name: 'Ask Claude' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    const dock = screen.getByRole('complementary', { hidden: true });
    expect(dock).toHaveAttribute('hidden');
    expect(dock).not.toBeVisible();

    await user.click(toggle);
    expect(dock).toBeVisible();
    expect(screen.getByRole('button', { name: 'Hide chat' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );

    await user.click(screen.getByRole('button', { name: 'Hide chat' }));
    expect(dock).not.toBeVisible();
    expect(dock.isConnected).toBe(true);
  });
});

describe('ScanProgressOverlay', () => {
  const PATH =
    '/Users/someone/Documents/_dev/a-very-long-project-name/.claude/worktrees/feature-branch/packages/deep/src';

  function run(patch: Partial<ScanProgress>): void {
    act(() => {
      useScanStore.setState({ status: 'running', progress: progress(patch) });
    });
  }

  it('announces phase changes only; counts and path update outside the live region', () => {
    useScanStore.setState({ status: 'running', progress: progress() });
    render(withClient(<ScanProgressOverlay />));

    const live = screen.getByRole('status');
    expect(live).toHaveAttribute('aria-live', 'polite');
    expect(live).toHaveTextContent('Finding repositories');
    const observer = new MutationObserver(() => undefined);
    observer.observe(live, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
    });

    run({ repos: 3, worktrees: 7, bytes: 2_500_000_000, currentPath: PATH });
    run({ repos: 4, worktrees: 9, bytes: 3_100_000_000, currentPath: `${PATH}/more` });
    expect(observer.takeRecords()).toHaveLength(0);
    expect(live).toHaveTextContent('Finding repositories');

    const overlay = screen.getByRole('region', { name: 'Scan progress' });
    expect(within(overlay).getByText('4')).toBeInTheDocument();
    expect(within(overlay).getByText('9')).toBeInTheDocument();
    expect(within(overlay).getByText('3.1 GB')).toBeInTheDocument();
    const shown = middleEllipsis(`${PATH}/more`, OVERLAY_PATH_MAX_CHARS);
    expect(within(overlay).getByText(shown)).toHaveAttribute('title', `${PATH}/more`);
    expect(live).not.toHaveTextContent(shown);

    run({ phase: 'git', repos: 4, worktrees: 9, bytes: 3_100_000_000, currentPath: PATH });
    expect(live).toHaveTextContent('Reading git state');
    expect(observer.takeRecords().length).toBeGreaterThan(0);
    observer.disconnect();
  });

  it('Cancel calls scan:cancel', async () => {
    const user = userEvent.setup();
    const scanCancel = vi.spyOn(client, 'scanCancel');
    useScanStore.setState({ status: 'running', progress: progress() });
    render(withClient(<ScanProgressOverlay />));

    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(scanCancel).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Cancelling…' })).toBeDisabled();
  });

  it('can be sent to the background without cancelling', async () => {
    const user = userEvent.setup();
    const scanCancel = vi.spyOn(client, 'scanCancel');
    useScanStore.setState({ status: 'running', progress: progress() });
    render(withClient(<ScanProgressOverlay />));

    await user.click(screen.getByRole('button', { name: 'Continue in background' }));
    expect(screen.queryByRole('region', { name: 'Scan progress' })).not.toBeInTheDocument();
    expect(scanCancel).not.toHaveBeenCalled();
  });

  it('after a cancel it says the partial results are showing', () => {
    useScanStore.setState({
      status: 'failed',
      progress: null,
      lastError: { code: 'CANCELLED', message: 'The scan was cancelled.' },
    });
    render(withClient(<ScanProgressOverlay />));
    expect(screen.getByText(CANCELLED_NOTICE)).toBeInTheDocument();
    expect(CANCELLED_NOTICE).toBe('Scan cancelled — showing partial results');
    expect(screen.queryByRole('region', { name: 'Scan progress' })).not.toBeInTheDocument();
  });

  it('renders nothing when idle or ready', () => {
    useScanStore.setState({ status: 'ready' });
    const { container } = render(withClient(<ScanProgressOverlay />));
    expect(container).toBeEmptyDOMElement();
  });

  it('leaves the old data in place under a forced rescan', () => {
    const scan = buildFixtureScan();
    useScanStore.setState({
      result: scan,
      scannedAt: scan.scannedAt,
      status: 'running',
      progress: null,
    });
    render(
      withClient(
        <>
          <Sidebar />
          <ScanProgressOverlay />
        </>,
      ),
    );
    expect(screen.getByRole('region', { name: 'Scan progress' })).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: `Worktrees ${scan.worktrees.length}` }),
    ).toBeVisible();
  });
});

describe('NoticeBanner', () => {
  it('renders notices as dismissible banners and dismissing removes them from the store', async () => {
    const user = userEvent.setup();
    useUiStore.getState().pushNotice('3 queued items no longer exist');
    useUiStore.getState().pushNotice('Another notice');
    render(<NoticeBanner />);

    expect(screen.getByText('3 queued items no longer exist')).toBeInTheDocument();
    expect(screen.getByText('Another notice')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Dismiss' })).toHaveLength(2);

    await user.click(screen.getAllByRole('button', { name: 'Dismiss' })[0]!);
    expect(screen.queryByText('3 queued items no longer exist')).not.toBeInTheDocument();
    expect(screen.getByText('Another notice')).toBeInTheDocument();
    expect(useUiStore.getState().notices.map((notice) => notice.text)).toEqual(['Another notice']);

    await user.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(useUiStore.getState().notices).toHaveLength(0);
    expect(screen.queryByText('Another notice')).not.toBeInTheDocument();
  });

  it('renders nothing without notices', () => {
    const { container } = render(<NoticeBanner />);
    expect(container).toBeEmptyDOMElement();
  });
});

describe('StatusMessage', () => {
  it('error variant is an alert with copy and a recovery action', async () => {
    const user = userEvent.setup();
    const onRescan = vi.fn();
    render(
      <StatusMessage
        variant="error"
        title="The scan failed"
        description="Check that git is installed, then try again."
        action={{ label: 'Rescan', onClick: onRescan, primary: true }}
      />,
    );
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('The scan failed');
    expect(alert).toHaveTextContent('Check that git is installed, then try again.');
    await user.click(within(alert).getByRole('button', { name: 'Rescan' }));
    expect(onRescan).toHaveBeenCalledTimes(1);
  });

  it('empty variant has no live role and offers two actions', () => {
    render(
      <StatusMessage
        variant="empty"
        title="No repositories found"
        description="Add a folder that contains git repos."
        action={{ label: 'Open Settings', onClick: vi.fn() }}
        secondaryAction={{ label: 'Rescan', onClick: vi.fn() }}
      />,
    );
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(screen.getByText('No repositories found')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Open Settings' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Rescan' })).toBeInTheDocument();
  });

  it('banner variant is a status, lists details, and dismisses', async () => {
    const user = userEvent.setup();
    const onDismiss = vi.fn();
    render(
      <StatusMessage
        variant="banner"
        tone="warn"
        title="12 folders couldn't be read — grant Full Disk Access"
        details={{ summary: 'Show folders', items: ['/Users/a/Library', '/Users/a/Pictures'] }}
        onDismiss={onDismiss}
      />,
    );
    expect(screen.getByRole('status')).toHaveTextContent("12 folders couldn't be read");
    expect(screen.getByText('/Users/a/Library')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });
});

describe('IpcErrorStates', () => {
  it('shows a scan failure with a Rescan recovery that forces a scan', async () => {
    const user = userEvent.setup();
    const scanStart = vi
      .spyOn(client, 'scanStart')
      .mockResolvedValue({ ok: true, value: { status: 'started' } });
    useScanStore.setState({
      status: 'failed',
      lastError: { code: 'INTERNAL', message: 'scanCurrent did not complete.' },
    });
    render(withClient(<IpcErrorStates />));

    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent("The scan didn't finish");
    expect(alert).toHaveTextContent('scanCurrent did not complete.');
    await user.click(within(alert).getByRole('button', { name: 'Rescan' }));
    expect(scanStart).toHaveBeenCalledWith({ force: true });
  });

  it('shows nothing for a cancelled scan', () => {
    useScanStore.setState({
      status: 'failed',
      lastError: { code: 'CANCELLED', message: 'The scan was cancelled.' },
    });
    const { container } = render(withClient(<IpcErrorStates />));
    expect(container).toBeEmptyDOMElement();
  });

  it('shows a settings load failure and retries settings:get', async () => {
    const user = userEvent.setup();
    const settingsGet = vi.spyOn(client, 'settingsGet');
    useSettingsStore
      .getState()
      .setError({ code: 'INTERNAL', message: 'settingsGet did not complete.' });
    render(withClient(<IpcErrorStates />));

    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(settingsGet).toHaveBeenCalledTimes(1);
    await waitFor(() => {
      expect(useSettingsStore.getState().lastError).toBeNull();
    });
  });
});
