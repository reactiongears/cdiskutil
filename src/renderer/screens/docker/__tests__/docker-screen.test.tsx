import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DockerInfo,
  DockerItem,
  IpcResult,
  ScanResult,
  ToolsStatus,
  ToolStatus,
} from '@shared/contracts';
import { reasonCopy } from '@lib/safety/display';
import { Sidebar } from '../../../components/sidebar';
import { clearResourceCache } from '../../../hooks/use-keyed-resource';
import { ClientProvider } from '../../../ipc/client';
import { createFakeClient, type FakeClient } from '../../../ipc/fake-client';
import { buildFixtureScan } from '../../../ipc/fixtures';
import { useScanStore } from '../../../state/scan-store';
import { useSettingsStore } from '../../../state/settings-store';
import { useUiStore } from '../../../state/ui-store';
import { DockerScreen } from '../docker-screen';

const initialUi = useUiStore.getState();
const initialScan = useScanStore.getState();
const initialSettings = useSettingsStore.getState();

let client: FakeClient;

function mount(scan: ScanResult = buildFixtureScan(), withSidebar = false): void {
  useScanStore.setState({ result: scan, status: 'ready', scannedAt: scan.scannedAt });
  render(
    <ClientProvider client={client}>
      {withSidebar ? <Sidebar /> : null}
      <DockerScreen />
    </ClientProvider>,
  );
}

function claudeStatus(claude: Partial<ToolStatus>): IpcResult<ToolsStatus> {
  return {
    ok: true as const,
    value: {
      git: { found: true, path: '/usr/bin/git', version: '2.47.1', compatible: true },
      docker: { found: true, path: '/usr/local/bin/docker', version: '27.4.0', compatible: true },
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

function scanWithItems(map: (item: DockerItem) => DockerItem): ScanResult {
  const scan = buildFixtureScan();
  return { ...scan, dockerItems: scan.dockerItems.map(map) };
}

function scanWithDocker(info: Partial<DockerInfo>, dockerItems: DockerItem[] = []): ScanResult {
  const scan = buildFixtureScan();
  return { ...scan, docker: { ...scan.docker, ...info }, dockerItems };
}

function checkbox(name: string, tableName?: string): HTMLElement {
  const scope = tableName ? within(screen.getByRole('table', { name: tableName })) : screen;
  return scope.getByRole('checkbox', { name });
}

/** Names in the first column of a table's body rows. */
function rowNames(tableName: string): string[] {
  const table = screen.getByRole('table', { name: tableName });
  return within(table)
    .getAllByRole('rowheader')
    .map((header) => within(header).getByRole('button').textContent ?? '');
}

describe('Docker screen: summary', () => {
  it('shows the total, the four tiles and the VM disk line', () => {
    mount();
    const tiles = within(screen.getByRole('list', { name: 'Docker summary' }));
    for (const label of ['Images', 'Build cache', 'Volumes', 'Containers']) {
      expect(tiles.getByText(label)).toBeInTheDocument();
    }
    expect(tiles.getByText('12.9 GB')).toBeInTheDocument();
    expect(tiles.getByText('Reclaimable now')).toBeInTheDocument();
    expect(tiles.getByText('1 looks like a database')).toBeInTheDocument();
    expect(tiles.getByText('2 stopped')).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1 }).textContent).toMatch(/^Docker · \d/);
    expect(screen.getByText(/VM disk \(Docker\.raw\): 65\.1 GB/)).toBeInTheDocument();
    expect(
      screen.getByText(/macOS gets it back after Docker Desktop compacts its disk/),
    ).toBeInTheDocument();
  });

  it('hides the VM disk line when vmDiskBytes is null', () => {
    mount(scanWithDocker({ vmDiskBytes: null }, buildFixtureScan().dockerItems));
    expect(screen.getByRole('table', { name: 'Volumes' })).toBeInTheDocument();
    expect(screen.queryByText(/Docker\.raw/)).not.toBeInTheDocument();
    expect(screen.queryByText(/compacts its disk/)).not.toBeInTheDocument();
  });
});

describe('Docker screen: selectability follows evaluation.removable', () => {
  it('lets a database volume (Keep) be selected and queued', async () => {
    mount();
    const row = screen.getByRole('row', { name: /foundana_pgdata/ });
    expect(within(row).getByText('Keep')).toBeInTheDocument();
    expect(within(row).getByText('Database')).toBeInTheDocument();
    const box = checkbox('Select foundana_pgdata');
    expect(box).toBeEnabled();
    await userEvent.click(box);
    await userEvent.click(screen.getByRole('button', { name: /Add 1 to cleanup queue/ }));
    const queued = [...useUiStore.getState().cleanupQueue.values()];
    expect(queued.map((entry) => entry.label)).toEqual(['foundana_pgdata']);
    expect(queued[0]?.override).toBe(false);
  });

  it('blocks in-use volumes, images and running containers with their reason', () => {
    mount();
    const inUse = reasonCopy('in_use');
    for (const [name, table] of [
      ['Select supabase_db_signjive', 'Volumes'],
      ['Select signjive-web:latest', 'Images'],
      ['Select signjive-web-1', 'Containers'],
      ['Select supabase_db_signjive', 'Containers'],
    ] as const) {
      const box = checkbox(name, table);
      expect(box).toBeDisabled();
      expect(box).toHaveAccessibleDescription(inUse);
    }
    expect(checkbox('Select node:22-alpine')).toBeEnabled();
    expect(checkbox('Select foundana-redis-1')).toBeEnabled();
  });

  it('blocks a volume whose use is unknown', () => {
    mount(
      scanWithItems((item) =>
        item.dockerId === 'signjive_next_cache'
          ? {
              ...item,
              inUse: 'unknown',
              safety: {
                removable: false,
                needsOverride: false,
                needsTypedConfirm: false,
                verdict: 'Keep',
                tile: 'unknown',
                reasons: ['in_use_unknown'],
              },
            }
          : item,
      ),
    );
    const box = checkbox('Select signjive_next_cache');
    expect(box).toBeDisabled();
    expect(box).toHaveAccessibleDescription(reasonCopy('in_use_unknown'));
  });

  it('select-all skips blocked rows and shows an indeterminate-free full state', async () => {
    mount();
    await userEvent.click(checkbox('Select all volumes'));
    expect(checkbox('Select supabase_db_signjive', 'Volumes')).not.toBeChecked();
    expect(checkbox('Select foundana_pgdata')).toBeChecked();
    expect(checkbox('Select signjive_next_cache')).toBeChecked();
    expect(checkbox('Select rag_lab_models')).toBeChecked();
    expect(screen.getByRole('region', { name: 'Docker selection' })).toHaveTextContent(
      '3 selected',
    );
    await userEvent.click(checkbox('Select all volumes'));
    expect(screen.queryByRole('region', { name: 'Docker selection' })).not.toBeInTheDocument();
  });
});

describe('Docker screen: tables', () => {
  it('renders running and stopped containers with state as text', () => {
    mount();
    const table = within(screen.getByRole('table', { name: 'Containers' }));
    const running = table.getByRole('row', { name: /signjive-web-1/ });
    const stopped = table.getByRole('row', { name: /foundana-redis-1/ });
    expect(within(running).getByText('Running')).toBeInTheDocument();
    expect(within(stopped).getByText('Exited')).toBeInTheDocument();
    expect(within(stopped).getByText('redis:7')).toBeInTheDocument();
    expect(checkbox('Select foundana-redis-1', 'Containers')).toBeEnabled();
    expect(checkbox('Select signjive-web-1', 'Containers')).toBeDisabled();
  });

  it('labels the last-write source and shows the verdict label', () => {
    mount();
    const row = within(screen.getByRole('row', { name: /rag_lab_models/ }));
    expect(row.getByText('from created date')).toBeInTheDocument();
    expect(row.getByText('Review')).toBeInTheDocument();
  });

  it('shows Docker\'s reclaimable figures on the prune rows, "up to" for images', () => {
    mount();
    const table = within(screen.getByRole('table', { name: 'Build cache and dangling images' }));
    expect(table.getByRole('row', { name: /Build cache/ })).toHaveTextContent('12.9 GB');
    expect(table.getByRole('row', { name: /Dangling images/ })).toHaveTextContent('up to 3.5 GB');
    expect(checkbox('Select Build cache')).toBeEnabled();
  });

  it('sorts with aria-sort and reorders rows', async () => {
    mount();
    const table = screen.getByRole('table', { name: 'Volumes' });
    const sizeHeader = within(table).getByRole('columnheader', { name: /Size/ });
    const nameHeader = within(table).getByRole('columnheader', { name: /Volume/ });
    expect(sizeHeader).toHaveAttribute('aria-sort', 'descending');
    expect(nameHeader).toHaveAttribute('aria-sort', 'none');
    expect(rowNames('Volumes')[0]).toContain('foundana_pgdata');

    await userEvent.click(within(nameHeader).getByRole('button'));
    expect(nameHeader).toHaveAttribute('aria-sort', 'ascending');
    expect(sizeHeader).toHaveAttribute('aria-sort', 'none');
    expect(rowNames('Volumes')[0]).toContain('foundana_pgdata');
    expect(rowNames('Volumes')[3]).toContain('supabase_db_signjive');

    await userEvent.click(within(nameHeader).getByRole('button'));
    expect(nameHeader).toHaveAttribute('aria-sort', 'descending');
    expect(rowNames('Volumes')[0]).toContain('supabase_db_signjive');
  });
});

describe('Docker screen: sizes unavailable', () => {
  it('shows dashes and a note while the lists still render', () => {
    mount(scanWithItems((item) => ({ ...item, sizeBytes: null })));
    expect(screen.getByText('Sizes are unavailable')).toBeInTheDocument();
    expect(screen.getByRole('table', { name: 'Volumes' })).toBeInTheDocument();
    expect(screen.getByRole('table', { name: 'Images' })).toBeInTheDocument();
    const row = screen.getByRole('row', { name: /foundana_pgdata/ });
    expect(within(row).getByText('—', { selector: 'td' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(/^Docker$/);
    expect(checkbox('Select foundana_pgdata')).toBeEnabled();
  });
});

describe('Docker screen: state banners', () => {
  const cases: [DockerInfo['state'], string][] = [
    ['not_installed', "Docker isn't installed"],
    ['not_running', "Docker isn't running"],
    ['timed_out', "Docker didn't respond in time"],
    ['unsupported_context', "This Docker context isn't supported"],
  ];

  it.each(cases)('renders the %s banner instead of tables', (state, title) => {
    mount(scanWithDocker({ state, vmDiskBytes: null }), true);
    expect(screen.getByText(title)).toBeInTheDocument();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    expect(screen.queryByRole('list', { name: 'Docker summary' })).not.toBeInTheDocument();
    expect(screen.getByText(/Worktree features/)).toBeInTheDocument();
    const nav = within(screen.getByRole('navigation', { name: 'Sections' }));
    expect(nav.getByRole('button', { name: /Worktrees/ })).toHaveTextContent('15');
  });

  it('offers Rescan from the banner', async () => {
    const start = vi.spyOn(client, 'scanStart');
    mount(scanWithDocker({ state: 'not_running' }));
    await userEvent.click(screen.getByRole('button', { name: 'Rescan' }));
    expect(start).toHaveBeenCalledWith({ force: true });
  });
});

describe('Docker screen: detail panel', () => {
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
    vi.spyOn(client, 'summaryGet').mockResolvedValue({
      ok: true,
      value: { state: 'unavailable', reason: 'agent_unavailable' },
    });
    vi.spyOn(client, 'toolsStatus').mockResolvedValue(claudeStatus(claude));
    mount();
    await userEvent.click(screen.getByRole('button', { name: /^foundana_pgdata/ }));
    const panel = screen.getByRole('complementary', { name: 'Selected Docker item' });
    expect(await within(panel).findByText(copy)).toBeInTheDocument();
    expect(within(panel).queryByText(/Make sure the Claude CLI/)).toBeNull();
  });

  it("shows loading, then the safety reasons and Claude's read", async () => {
    const real = client.dockerDetails.bind(client);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.spyOn(client, 'dockerDetails').mockImplementationOnce(async (itemId) => {
      await gate;
      return real(itemId);
    });
    mount();
    await userEvent.click(screen.getByRole('button', { name: /^foundana_pgdata/ }));
    const panel = screen.getByRole('complementary', { name: 'Selected Docker item' });
    expect(within(panel).getByText('Loading details…')).toBeInTheDocument();
    release();
    expect(
      await within(panel).findByRole('heading', { level: 2, name: 'foundana_pgdata' }),
    ).toBeInTheDocument();
    expect(within(panel).getByText('Volume · local database')).toBeInTheDocument();
    expect(within(panel).getByText(reasonCopy('database_volume'))).toBeInTheDocument();
    expect(await within(panel).findByText(/holds database data; keep it/)).toBeInTheDocument();
    expect(within(panel).getByRole('button', { name: 'Add to cleanup queue' })).toBeEnabled();
  });

  it('blocks the panel action for an in-use item and points at the reasons', async () => {
    mount();
    await userEvent.click(
      within(screen.getByRole('table', { name: 'Volumes' })).getByRole('button', {
        name: /^supabase_db_signjive/,
      }),
    );
    const panel = screen.getByRole('complementary', { name: 'Selected Docker item' });
    await within(panel).findByRole('heading', { level: 2, name: 'supabase_db_signjive' });
    const button = within(panel).getByRole('button', { name: 'Add to cleanup queue' });
    expect(button).toBeDisabled();
    expect(button).toHaveAccessibleDescription(reasonCopy('in_use'));
  });

  it('shows an error with Retry when the details fail to load', async () => {
    vi.spyOn(client, 'dockerDetails').mockResolvedValueOnce({
      ok: false,
      error: { code: 'INTERNAL', message: 'The details failed to load.' },
    });
    mount();
    await userEvent.click(screen.getByRole('button', { name: /^foundana_pgdata/ }));
    const panel = screen.getByRole('complementary', { name: 'Selected Docker item' });
    expect(await within(panel).findByText("Couldn't load this item")).toBeInTheDocument();
    await userEvent.click(within(panel).getByRole('button', { name: 'Retry' }));
    expect(
      await within(panel).findByRole('heading', { level: 2, name: 'foundana_pgdata' }),
    ).toBeInTheDocument();
  });

  it('asks before generating a summary when auto-generation is off', async () => {
    useSettingsStore.setState({ summaryAutoGenerate: false });
    const get = vi.spyOn(client, 'summaryGet');
    mount();
    await userEvent.click(screen.getByRole('button', { name: /^foundana_pgdata/ }));
    const panel = screen.getByRole('complementary', { name: 'Selected Docker item' });
    await userEvent.click(await within(panel).findByRole('button', { name: 'Generate summary' }));
    expect(await within(panel).findByText(/holds database data; keep it/)).toBeInTheDocument();
    expect(get).toHaveBeenCalledTimes(1);
  });
});
