import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ErrorCode, ScanResult } from '@shared/contracts';
import { formatBytes } from '@lib/format/format';
import { summarizeTiles } from '@lib/safety/display';
import { ClientProvider } from '../../../ipc/client';
import { createFakeClient, type FakeClient } from '../../../ipc/fake-client';
import type { FakeClientOptions } from '../../../ipc/scenarios';
import { useScanStore } from '../../../state/scan-store';
import { useSettingsStore } from '../../../state/settings-store';
import { useUiStore } from '../../../state/ui-store';
import { VERDICT_LABEL, buildLegend } from '../legend';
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
  vi.restoreAllMocks();
});

/** Runs a scan on a fake client built for `options` and returns its final result. */
async function scanWith(options: FakeClientOptions = {}): Promise<ScanResult> {
  client.dispose();
  client = createFakeClient(options);
  const started = await client.scanStart({ force: true });
  expect(started.ok).toBe(true);
  let final: ScanResult | null = null;
  await waitFor(async () => {
    const current = await client.scanCurrent();
    if (current.ok && !current.value.running && current.value.result?.final === true) {
      final = current.value.result;
    }
    expect(final).not.toBeNull();
  });
  if (final === null) throw new Error('scan did not finish');
  return final;
}

function seedResult(result: ScanResult): void {
  useScanStore.setState({
    result,
    status: 'ready',
    scannedAt: result.scannedAt,
    currentLoaded: true,
  });
}

function seedNeverScanned(): void {
  useScanStore.setState({ result: null, status: 'idle', currentLoaded: true });
}

function seedFailure(code: ErrorCode, message = 'Something went wrong.'): void {
  useScanStore.setState({
    result: null,
    status: 'failed',
    lastError: { code, message },
    currentLoaded: true,
  });
}

function mount(): void {
  render(
    <ClientProvider client={client}>
      <OverviewScreen />
    </ClientProvider>,
  );
}

describe('Overview: results', () => {
  it('shows tile totals that equal summarizeTiles for the fixture scan', async () => {
    const result = await scanWith();
    seedResult(result);
    mount();

    const totals = summarizeTiles(result);
    const expected: [string, number][] = [
      ['Safe to remove now', totals.safe],
      ['Worth a look', totals.review],
      ['Has unsaved work', totals.unsaved],
      ['Keep', totals.keep],
    ];
    for (const [label, bytes] of expected) {
      const tile = screen.getByRole('group', { name: label });
      expect(within(tile).getByText(formatBytes(bytes))).toBeInTheDocument();
    }
  });

  it('shows the headline total and the worktrees / Docker split', async () => {
    const result = await scanWith();
    seedResult(result);
    mount();

    const legend = buildLegend(result);
    expect(
      screen.getByRole('heading', {
        level: 1,
        name: `${formatBytes(legend.totalBytes)} of Claude clutter`,
      }),
    ).toBeInTheDocument();
    expect(
      screen.getByText(new RegExp(`${formatBytes(legend.worktreeBytes)} in \\d+ git worktrees`)),
    ).toBeInTheDocument();
    expect(screen.getByText(/in Docker images, cache and volumes/)).toBeInTheDocument();
  });

  it('gives same-named repos in different folders their own legend rows', async () => {
    const base = await scanWith();
    const template = base.worktrees[0]!;
    const sized = (path: string, primary: boolean): ScanResult['worktrees'][number] => ({
      ...template,
      itemId: `wt:${path}`,
      path,
      repo: 'api',
      sizeBytes: 1000,
      breakdown: [],
      flags: { ...template.flags, primary },
    });
    const result: ScanResult = {
      ...base,
      dockerItems: [],
      worktrees: [
        sized('/Users/me/work/api', true),
        sized('/Users/me/work/api/.claude/worktrees/feat-a', false),
        sized('/Users/me/personal/api', true),
      ],
    };
    const rows = buildLegend(result).groups[0]?.rows ?? [];
    expect(rows.map((row) => [row.label, row.sizeBytes])).toEqual([
      ['api (work)', 2000],
      ['api (personal)', 1000],
    ]);
    expect(new Set(rows.map((row) => row.key)).size).toBe(2);
  });

  it('lists legend rows with sizes and verdict icons that carry text labels', async () => {
    const result = await scanWith();
    seedResult(result);
    mount();

    const legendRegion = screen.getByRole('region', { name: 'Legend' });
    const model = buildLegend(result);
    const rows = model.groups.flatMap((group) => group.rows);
    expect(rows.length).toBeGreaterThan(0);

    const items = within(legendRegion).getAllByRole('listitem');
    expect(items).toHaveLength(rows.length);
    rows.forEach((row, index) => {
      const item = items[index];
      if (!item) throw new Error('missing legend row');
      expect(item).toHaveTextContent(row.label);
      expect(item).toHaveTextContent(formatBytes(row.sizeBytes));
      if (row.verdict) expect(item).toHaveTextContent(VERDICT_LABEL[row.verdict]);
    });
    expect(rows.some((row) => row.verdict !== null)).toBe(true);

    const worktreeRows = model.groups[0]?.rows ?? [];
    expect(worktreeRows.length).toBeLessThanOrEqual(4);
    expect(within(legendRegion).getByText('Docker')).toBeInTheDocument();
    // Icons are decorative; the label next to each one is the accessible text.
    for (const icon of legendRegion.querySelectorAll('svg')) {
      expect(icon).toHaveAttribute('aria-hidden', 'true');
    }
  });
});

describe('Overview: never scanned', () => {
  it('starts a non-forced scan from Start scan', async () => {
    seedNeverScanned();
    const scanStart = vi.spyOn(client, 'scanStart');
    mount();

    await userEvent.click(screen.getByRole('button', { name: 'Start scan' }));
    expect(scanStart).toHaveBeenCalledWith({ force: false });
    await waitFor(() => {
      expect(useScanStore.getState().status).toBe('running');
    });
  });

  it('picks a folder and saves it when Add a dev folder is used', async () => {
    client.dispose();
    client = createFakeClient({ pickDirectory: '/Users/mike/Code' });
    seedNeverScanned();
    const pick = vi.spyOn(client, 'dialogPickDirectory');
    const save = vi.spyOn(client, 'settingsSet');
    mount();

    await userEvent.click(screen.getByRole('button', { name: 'Add a dev folder' }));
    await waitFor(() => {
      expect(save).toHaveBeenCalledTimes(1);
    });
    expect(pick).toHaveBeenCalledTimes(1);
    const patch = save.mock.calls[0]?.[0];
    expect(patch?.devRoots).toContain('/Users/mike/Code');
    await waitFor(() => {
      expect(useSettingsStore.getState().devRoots).toContain('/Users/mike/Code');
    });
  });

  it('sends nothing to settings:set when the picker is cancelled', async () => {
    client.dispose();
    client = createFakeClient({ pickDirectory: null });
    seedNeverScanned();
    const pick = vi.spyOn(client, 'dialogPickDirectory');
    const save = vi.spyOn(client, 'settingsSet');
    mount();

    await userEvent.click(screen.getByRole('button', { name: 'Add a dev folder' }));
    await waitFor(() => {
      expect(pick).toHaveBeenCalledTimes(1);
    });
    expect(save).not.toHaveBeenCalled();
  });
});

describe('Overview: scan failed', () => {
  const cases: [ErrorCode, string][] = [
    ['TOOL_MISSING', 'A required tool is missing'],
    ['BUSY', 'Another scan is already running'],
    ['TIMEOUT', 'The scan took too long'],
    ['CANCELLED', 'The scan was cancelled'],
  ];

  it.each(cases)('has its own copy for %s', (code, title) => {
    seedFailure(code);
    mount();
    expect(screen.getByRole('alert')).toHaveTextContent(title);
  });

  it('uses distinct copy for every handled code', () => {
    const seen = new Set<string>();
    for (const [code] of cases) {
      useScanStore.setState(initialScan, true);
      seedFailure(code);
      const view = render(
        <ClientProvider client={client}>
          <OverviewScreen />
        </ClientProvider>,
      );
      seen.add(screen.getByRole('alert').textContent);
      view.unmount();
    }
    expect(seen.size).toBe(cases.length);
  });

  it('falls back to the error message for other codes and offers a forced rescan', async () => {
    seedFailure('INTERNAL', 'The scan stopped unexpectedly.');
    const scanStart = vi.spyOn(client, 'scanStart');
    mount();

    expect(screen.getByRole('alert')).toHaveTextContent('The scan stopped unexpectedly.');
    await userEvent.click(screen.getByRole('button', { name: 'Scan again' }));
    expect(scanStart).toHaveBeenCalledWith({ force: true });
  });
});

describe('Overview: permission denied', () => {
  it('lists the denied paths, opens System Settings and shows the restart hint', async () => {
    const result = await scanWith({ scan: 'permission_denied' });
    expect(result.deniedPaths.length).toBeGreaterThan(0);
    seedResult(result);
    const open = vi.spyOn(client, 'systemOpenPrivacySettings');
    mount();

    expect(
      screen.getByText(
        `${result.deniedPaths.length} folders couldn't be read — grant Full Disk Access`,
      ),
    ).toBeInTheDocument();
    expect(screen.getByText(/quit and reopen cdiskutil/)).toBeInTheDocument();
    const details = screen.getByText('Folders that could not be read').closest('details');
    if (!details) throw new Error('missing details list');
    for (const path of result.deniedPaths) {
      expect(within(details).getByText(path)).toBeInTheDocument();
    }
    // The rest of the Overview still renders from the readable folders.
    expect(screen.getByRole('group', { name: 'Keep' })).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Open System Settings' }));
    expect(open).toHaveBeenCalledTimes(1);
  });
});

describe('Overview: no repos', () => {
  it('asks for a dev folder when none is configured', async () => {
    const result = await scanWith({ scan: 'empty' });
    seedResult(result);
    useSettingsStore.setState({ loaded: true, devRoots: [], addedPaths: [] });
    mount();

    expect(screen.getByText('No dev folders to scan')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add a dev folder' })).toBeInTheDocument();
  });

  it('says no repos were found when roots exist, with Add and Rescan actions', async () => {
    const result = await scanWith({ scan: 'empty' });
    seedResult(result);
    useSettingsStore.setState({ loaded: true, devRoots: ['/Users/mike/Documents/_dev'] });
    const scanStart = vi.spyOn(client, 'scanStart');
    mount();

    expect(screen.getByText('No git repos found')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add a dev folder' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Rescan' }));
    expect(scanStart).toHaveBeenCalledWith({ force: true });
  });
});
