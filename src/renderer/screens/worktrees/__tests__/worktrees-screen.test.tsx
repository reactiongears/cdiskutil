import type { ReactNode } from 'react';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  IpcResult,
  ScanResult,
  ToolsStatus,
  ToolStatus,
  WorktreeItem,
} from '@shared/contracts';
import { reasonCopy } from '@lib/safety/display';
import { clearResourceCache } from '../../../hooks/use-keyed-resource';
import { ClientProvider } from '../../../ipc/client';
import { createFakeClient, type FakeClient } from '../../../ipc/fake-client';
import type { FakeClientOptions } from '../../../ipc/scenarios';
import { buildFixtureScan } from '../../../ipc/fixtures';
import { useScanStore } from '../../../state/scan-store';
import { useSettingsStore } from '../../../state/settings-store';
import { useUiStore } from '../../../state/ui-store';
import { WorktreesScreen } from '../worktrees-screen';

const initialUi = useUiStore.getState();
const initialScan = useScanStore.getState();
const initialSettings = useSettingsStore.getState();

let client: FakeClient;

function seed(scan: ScanResult): void {
  useScanStore.setState({ result: scan, status: 'ready', scannedAt: scan.scannedAt });
}

function mount(options: FakeClientOptions = {}, scan: ScanResult = buildFixtureScan()): void {
  client.dispose();
  client = createFakeClient(options);
  seed(scan);
  render(<ClientProvider client={client}>{<WorktreesScreen />}</ClientProvider>);
}

beforeEach(() => {
  clearResourceCache();
  useUiStore.setState(initialUi, true);
  useScanStore.setState(initialScan, true);
  useSettingsStore.setState(initialSettings, true);
  client = createFakeClient();
});

afterEach(() => {
  client.dispose();
  vi.restoreAllMocks();
});

function claudeStatus(claude: Partial<ToolStatus>): IpcResult<ToolsStatus> {
  return {
    ok: true as const,
    value: {
      git: { found: true, path: '/usr/bin/git', version: '2.47.1', compatible: true },
      docker: { found: false, path: null, version: null, compatible: false },
      claude: {
        found: true,
        path: '/usr/local/bin/claude',
        version: '2.1.400',
        compatible: true,
        requiredVersion: '2.1.311',
        recommendedVersion: '2.1.337',
        ...claude,
      },
    },
  };
}

function scanWithout(predicate: (item: WorktreeItem) => boolean): ScanResult {
  const scan = buildFixtureScan();
  return { ...scan, worktrees: scan.worktrees.filter((item) => !predicate(item)) };
}

/** Branch names of the body rows, top to bottom. */
function rowBranches(): string[] {
  const table = screen.getByRole('table');
  return within(table)
    .getAllByRole('rowheader')
    .map((header) => within(header).getByRole('button').textContent ?? '');
}

function openRow(branch: string): Promise<void> {
  return userEvent.click(screen.getByRole('button', { name: new RegExp(`${branch}(?!\\w)`) }));
}

function itemByBranch(branch: string): WorktreeItem {
  const found = buildFixtureScan().worktrees.find((item) => item.branch === branch);
  if (!found) throw new Error(`fixture has no ${branch}`);
  return found;
}

function chip(name: string): HTMLElement {
  return within(screen.getByRole('group', { name: 'Filter' })).getByRole('button', { name });
}

describe('Worktrees screen: filters', () => {
  it('shows counts that match the fixture and filters rows by badge', async () => {
    mount();
    for (const name of ['All 15', 'Merged 3', 'Uncommitted 1', 'Unpushed 1', 'Stale 2']) {
      expect(chip(name)).toBeInTheDocument();
    }
    await userEvent.click(chip('Stale 2'));
    expect(chip('Stale 2')).toHaveAttribute('aria-pressed', 'true');
    expect(rowBranches()).toHaveLength(2);
    expect(rowBranches().join(' ')).toContain('foundana/rag-eval');
  });

  it('shows the empty state with Show all when a filter has no rows', async () => {
    mount(
      {},
      scanWithout((item) => item.flags.stale && !item.flags.merged),
    );
    await userEvent.click(chip('Stale 0'));
    expect(screen.getByText('No worktrees match this filter')).toBeInTheDocument();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Show all' }));
    expect(screen.getByRole('table')).toBeInTheDocument();
    expect(chip('All 13')).toHaveAttribute('aria-pressed', 'true');
  });

  it('shows the no-worktrees empty state when only primaries exist', () => {
    mount(
      {},
      scanWithout((item) => !item.flags.primary),
    );
    expect(screen.getByText('No worktrees besides your main checkouts')).toBeInTheDocument();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
  });
});

describe('Worktrees screen: sorting', () => {
  it('toggles aria-sort and reorders rows by size and by last touched', async () => {
    mount();
    const sizeHeader = screen.getByRole('columnheader', { name: /Size/ });
    const touchedHeader = screen.getByRole('columnheader', { name: /Last touched/ });

    // Default: largest first (the 41.2 GB signjive primary), unsized rows last.
    expect(sizeHeader).toHaveAttribute('aria-sort', 'descending');
    expect(touchedHeader).toHaveAttribute('aria-sort', 'none');
    expect(rowBranches()[0]).toContain('main');
    expect(rowBranches()[0]).toContain('signjive');
    expect(rowBranches().at(-1)).toContain('jema-move/city-reno');

    await userEvent.click(within(sizeHeader).getByRole('button'));
    expect(sizeHeader).toHaveAttribute('aria-sort', 'ascending');
    expect(rowBranches()[0]).toContain('feat/cdu-v1');
    expect(rowBranches().at(-1)).toContain('jema-move/city-reno');

    // A new column starts oldest-first, then flips.
    await userEvent.click(within(touchedHeader).getByRole('button'));
    expect(touchedHeader).toHaveAttribute('aria-sort', 'ascending');
    expect(sizeHeader).toHaveAttribute('aria-sort', 'none');
    expect(rowBranches()[0]).toContain('jema-move/city-reno');

    await userEvent.click(within(touchedHeader).getByRole('button'));
    expect(touchedHeader).toHaveAttribute('aria-sort', 'descending');
    expect(rowBranches()[0]).toContain('feat/cdu-v1');
  });
});

describe('Worktrees screen: selection', () => {
  it('is indeterminate with a partial selection and never selects blocked rows', async () => {
    mount();
    const all = screen.getByRole('checkbox', { name: 'Select all worktrees' });
    expect(all).not.toBeChecked();

    await userEvent.click(
      screen.getByRole('checkbox', { name: 'Select foundana/foundana/rag-eval' }),
    );
    expect(all).toBePartiallyChecked();

    await userEvent.click(all);
    expect(all).toBeChecked();
    const scan = buildFixtureScan();
    const blocked = scan.worktrees.filter((item) => !item.safety.removable);
    const removable = scan.worktrees.filter((item) => item.safety.removable);
    expect(blocked.length).toBeGreaterThan(0);
    const selected = useUiStore.getState().selection.worktrees;
    expect(selected.size).toBe(removable.length);
    for (const item of blocked) expect(selected.has(item.itemId)).toBe(false);

    await userEvent.click(all);
    expect(useUiStore.getState().selection.worktrees.size).toBe(0);
  });

  it('exposes a primary row reason through aria-describedby', () => {
    mount();
    const primary = screen.getByRole('checkbox', { name: 'Select cdiskutil/main' });
    expect(primary).toBeDisabled();
    const reasonId = primary.getAttribute('aria-describedby');
    expect(reasonId).toBeTruthy();
    expect(document.getElementById(reasonId ?? '')).toHaveTextContent(reasonCopy('primary'));
  });

  it('adds the selected ItemIds with snapshots to the cleanup queue', async () => {
    mount();
    const a = itemByBranch('foundana/rag-eval');
    const b = itemByBranch('signjive/feat-pdf-export');
    await userEvent.click(
      screen.getByRole('checkbox', { name: 'Select foundana/foundana/rag-eval' }),
    );
    await userEvent.click(
      screen.getByRole('checkbox', { name: 'Select signjive/signjive/feat-pdf-export' }),
    );

    const bar = screen.getByRole('region', { name: 'Worktree selection' });
    const add = within(bar).getByRole('button', { name: /^Add 2 to cleanup queue · / });
    expect(add).toHaveTextContent('GB');
    await userEvent.click(add);

    const queue = useUiStore.getState().cleanupQueue;
    expect([...queue.keys()].sort()).toEqual([a.itemId, b.itemId].sort());
    expect(queue.get(a.itemId)).toEqual({
      itemId: a.itemId,
      label: 'foundana · foundana/rag-eval',
      sizeBytes: a.sizeBytes,
      override: false,
    });
    expect(useUiStore.getState().selection.worktrees.size).toBe(0);
    expect(screen.queryByRole('region', { name: 'Worktree selection' })).not.toBeInTheDocument();
  });
});

describe('Worktrees screen: detail panel', () => {
  it('shows loading, then reasons, the cached HEAD line, facts and the space breakdown', async () => {
    mount();
    const item = itemByBranch('signjive/hotfix-1198');
    const real = client.worktreeDetails.bind(client);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.spyOn(client, 'worktreeDetails').mockImplementationOnce(async (itemId) => {
      await gate;
      return real(itemId);
    });
    await openRow('signjive/hotfix-1198');
    expect(screen.getByText('Loading details…')).toBeInTheDocument();
    release();

    const panel = screen.getByRole('complementary', { name: 'Selected worktree' });
    expect(await within(panel).findByText('3 ahead · 58 behind upstream')).toBeInTheDocument();
    expect(within(panel).getByText(reasonCopy('merged'))).toBeInTheDocument();
    expect(
      await within(panel).findByText(`cached · HEAD ${item.headSha.slice(0, 7)}`),
    ).toBeInTheDocument();
    expect(within(panel).getByText('node_modules')).toBeInTheDocument();
    expect(within(panel).getByText(/Build folders you can clear: /)).toBeInTheDocument();
  });

  it('says "no upstream" when the branch has none', async () => {
    mount();
    await openRow('feat/cdu-v1');
    const panel = screen.getByRole('complementary', { name: 'Selected worktree' });
    expect(await within(panel).findByText('no upstream')).toBeInTheDocument();
  });

  it('shows an error with Retry when the details fail to load', async () => {
    mount();
    vi.spyOn(client, 'worktreeDetails').mockResolvedValueOnce({
      ok: false,
      error: { code: 'INTERNAL', message: 'The details failed to load.' },
    });
    await openRow('foundana/rag-eval');
    const panel = screen.getByRole('complementary', { name: 'Selected worktree' });
    expect(await within(panel).findByRole('alert')).toHaveTextContent(
      'The details failed to load.',
    );

    await userEvent.click(within(panel).getByRole('button', { name: 'Retry' }));
    expect(await within(panel).findByText(/Safety:/)).toBeInTheDocument();
  });

  it('calls summary:regenerate from Regenerate', async () => {
    mount();
    const item = itemByBranch('foundana/rag-eval');
    const regenerate = vi.spyOn(client, 'summaryRegenerate');
    await openRow('foundana/rag-eval');
    const panel = screen.getByRole('complementary', { name: 'Selected worktree' });
    await userEvent.click(await within(panel).findByRole('button', { name: 'Regenerate' }));
    expect(regenerate).toHaveBeenCalledWith(item.itemId);
    await waitFor(() => {
      expect(within(panel).getByRole('button', { name: 'Regenerate' })).toBeEnabled();
    });
  });

  it.each([
    ['Remove worktree', 'remove'],
    ['Remove worktree + delete branch', 'remove_with_branch'],
    [/^Clear build dirs only/, 'clear_build_dirs'],
  ] as const)(
    '%s creates a %s plan and opens the sheet without executing',
    async (label, action) => {
      mount();
      const item = itemByBranch('signjive/feat-pdf-export');
      const create = vi.spyOn(client, 'planCreate');
      const execute = vi.spyOn(client, 'cleanupExecute');
      await openRow('signjive/feat-pdf-export');
      const panel = screen.getByRole('complementary', { name: 'Selected worktree' });

      await userEvent.click(await within(panel).findByRole('button', { name: label }));

      await waitFor(() => {
        expect(useUiStore.getState().sheet).not.toBeNull();
      });
      expect(create).toHaveBeenCalledWith({ itemIds: [item.itemId], action });
      expect(useUiStore.getState().sheet).toMatchObject({ source: 'direct', phase: 'review' });
      expect(execute).not.toHaveBeenCalled();
    },
  );

  it('states that clearing build dirs means a reinstall or rebuild', async () => {
    mount();
    await openRow('signjive/feat-pdf-export');
    expect(await screen.findByText(/reinstall dependencies or rebuild/)).toBeInTheDocument();
  });

  it('disables removal for a primary checkout and explains why', async () => {
    mount();
    await userEvent.click(screen.getByRole('button', { name: /cdiskutil\s*main/ }));
    const panel = screen.getByRole('complementary', { name: 'Selected worktree' });
    const remove = await within(panel).findByRole('button', { name: 'Remove worktree' });
    expect(remove).toBeDisabled();
    expect(within(panel).getByText(reasonCopy('primary'))).toBeInTheDocument();
  });
});

describe('Worktrees screen: summaries', () => {
  it('shows the one-line summary in the table when Claude has one', async () => {
    mount();
    const row = screen.getByRole('button', { name: /foundana\/rag-eval/ }).closest('tr');
    expect(row).not.toBeNull();
    expect(
      await within(row as HTMLElement).findByText(/foundana\/rag-eval has work/),
    ).toBeInTheDocument();
  });

  it('falls back to git facts when summary:get returns unavailable', async () => {
    mount({ summaries: 'failed' });
    const row = screen.getByRole('button', { name: /signjive\/fix-auth-redirect/ }).closest('tr');
    const cells = within(row as HTMLElement).getAllByRole('cell');
    const summaryCell = cells[3];
    await waitFor(() => {
      expect(summaryCell).toHaveTextContent(
        'signjive/fix-auth-redirect · last touched 3 days ago · 7 files uncommitted',
      );
    });
  });

  it.each([
    [
      'not installed',
      { found: false, path: null, version: null, compatible: false },
      'Install Claude Code (the `claude` CLI) and sign in.',
    ],
    [
      'too old',
      { version: '2.1.300', compatible: false },
      'Your Claude Code is version 2.1.300; cdiskutil needs 2.1.311 or newer. Run `claude update`.',
    ],
  ])('explains an unavailable agent when claude is %s', async (_name, claude, copy) => {
    mount({ summaries: 'agent_unavailable' });
    vi.spyOn(client, 'toolsStatus').mockResolvedValue(claudeStatus(claude));
    await openRow('foundana/rag-eval');
    const panel = screen.getByRole('complementary', { name: 'Selected worktree' });
    expect(await within(panel).findByText(copy)).toBeInTheDocument();
    expect(within(panel).queryByText(/Make sure the Claude CLI/)).toBeNull();
  });

  it('does not call summary:get on its own when auto-generate is off', async () => {
    useSettingsStore.setState({ summaryAutoGenerate: false });
    mount();
    const get = vi.spyOn(client, 'summaryGet');
    await openRow('foundana/rag-eval');
    const panel = screen.getByRole('complementary', { name: 'Selected worktree' });
    const generate = await within(panel).findByRole('button', { name: 'Generate summary' });
    expect(get).not.toHaveBeenCalled();

    await userEvent.click(generate);
    expect(get).toHaveBeenCalledTimes(1);
    expect(await within(panel).findByText(/cached · HEAD /)).toBeInTheDocument();
  });
});

describe('Worktrees screen: markup', () => {
  it('uses no inline styles and labels every column header', () => {
    const view = renderScreen();
    expect(view.container.querySelectorAll('[style]')).toHaveLength(0);
    for (const header of screen.getAllByRole('columnheader')) {
      expect(header).toHaveAttribute('scope', 'col');
    }
  });
});

function renderScreen(): ReturnType<typeof render> {
  seed(buildFixtureScan());
  const ui: ReactNode = (
    <ClientProvider client={client}>
      <WorktreesScreen />
    </ClientProvider>
  );
  return render(ui);
}
