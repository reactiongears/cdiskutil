import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DockerItem, ItemId, ScanResult, WorktreeItem } from '@shared/contracts';
import { ContainersTable, VolumesTable } from '../../../screens/docker/docker-tables';
import { DEFAULT_SORT as DOCKER_SORT } from '../../../screens/docker/docker-format';
import { WorktreeTable } from '../../../screens/worktrees/worktree-table';
import { DEFAULT_SORT, sortWorktrees } from '../../../screens/worktrees/worktree-format';
import { WorktreesScreen } from '../../../screens/worktrees/worktrees-screen';
import { clearResourceCache } from '../../../hooks/use-keyed-resource';
import { ClientProvider } from '../../../ipc/client';
import { createFakeClient, type FakeClient } from '../../../ipc/fake-client';
import { buildFixtureScan, buildLargeScan } from '../../../ipc/fixtures';
import { useScanStore } from '../../../state/scan-store';
import { useSettingsStore } from '../../../state/settings-store';
import { useUiStore } from '../../../state/ui-store';
import { VIRTUALIZE_ABOVE } from '../use-virtual-rows';

const initialUi = useUiStore.getState();
const initialScan = useScanStore.getState();
const initialSettings = useSettingsStore.getState();

let client: FakeClient;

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

const noop = (): void => undefined;

function worktrees(count: number): WorktreeItem[] {
  return buildLargeScan(count).scan.worktrees;
}

function renderWorktreeTable(rows: readonly WorktreeItem[], overrides = {}): void {
  render(
    <ClientProvider client={client}>
      <WorktreeTable
        rows={rows}
        selection={new Set<ItemId>()}
        activeId={null}
        sort={DEFAULT_SORT}
        now={0}
        summaryAutoGenerate={false}
        onSort={noop}
        onToggleRow={noop}
        onToggleAll={noop}
        onActivate={noop}
        {...overrides}
      />
    </ClientProvider>,
  );
}

function bodyRows(): HTMLElement[] {
  // Spacer rows are aria-hidden, so the role query leaves them out; the header row is first.
  return screen.getAllByRole('row').slice(1);
}

function dockerRows(kind: 'volume' | 'container', count: number): DockerItem[] {
  const template = buildFixtureScan().dockerItems.find((item) => item.dockerKind === kind);
  if (!template) throw new Error(`fixture has no ${kind}`);
  return Array.from({ length: count }, (_, i) => ({
    ...template,
    itemId: `${template.itemId}-${i}` as ItemId,
    dockerId: `${template.dockerId}-${i}`,
    name: `${kind}-${String(i).padStart(4, '0')}`,
  }));
}

describe('Worktrees table: virtualization', () => {
  it('windows 1,000 rows and keeps the header-inclusive row counts', () => {
    renderWorktreeTable(worktrees(1000));
    const table = screen.getByRole('table');
    expect(table).toHaveAttribute('aria-rowcount', '1001');
    const rows = bodyRows();
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.length).toBeLessThan(60);
    expect(rows[0]).toHaveAttribute('aria-rowindex', '2');
    expect(within(table).getAllByRole('columnheader')).toHaveLength(6);
  });

  it('renders every row, without row counts, at 200 rows or fewer', () => {
    renderWorktreeTable(worktrees(VIRTUALIZE_ABOVE));
    expect(screen.getByRole('table')).not.toHaveAttribute('aria-rowcount');
    expect(bodyRows()).toHaveLength(VIRTUALIZE_ABOVE);
    expect(bodyRows()[0]).not.toHaveAttribute('aria-rowindex');
  });

  it('starts windowing one row above the threshold', () => {
    renderWorktreeTable(worktrees(VIRTUALIZE_ABOVE + 1));
    expect(screen.getByRole('table')).toHaveAttribute(
      'aria-rowcount',
      String(VIRTUALIZE_ABOVE + 2),
    );
    expect(bodyRows().length).toBeLessThan(VIRTUALIZE_ABOVE);
  });

  it('keeps selection and sort controls working', async () => {
    const onToggleRow = vi.fn();
    const onToggleAll = vi.fn();
    const onSort = vi.fn();
    const rows = sortWorktrees(
      worktrees(1000).map((item) => ({
        ...item,
        safety: { ...item.safety, removable: true },
      })),
      DEFAULT_SORT,
    );
    renderWorktreeTable(rows, { onToggleRow, onToggleAll, onSort });
    const first = rows[0];
    if (!first) throw new Error('no rows');

    await userEvent.click(screen.getAllByRole('checkbox', { name: /^Select bulk-repo/ })[0]!);
    expect(onToggleRow).toHaveBeenCalledWith(first.itemId);

    await userEvent.click(screen.getByRole('checkbox', { name: 'Select all worktrees' }));
    expect(onToggleAll).toHaveBeenCalledWith(true);

    await userEvent.click(
      within(screen.getByRole('columnheader', { name: /Size/ })).getByRole('button'),
    );
    expect(onSort).toHaveBeenCalledWith('size');
  });
});

describe('Worktrees screen over a large scan', () => {
  function mountLarge(scan: ScanResult): void {
    useScanStore.setState({ result: scan, status: 'ready', scannedAt: scan.scannedAt });
    render(
      <ClientProvider client={client}>
        <WorktreesScreen />
      </ClientProvider>,
    );
  }

  function firstBranch(): string {
    const header = within(bodyRows()[0]!).getByRole('rowheader');
    return within(header).getByRole('button').textContent ?? '';
  }

  it('sorts, filters and selects as the plain table does', async () => {
    const { scan } = buildLargeScan(1000);
    mountLarge(scan);
    const table = screen.getByRole('table');
    expect(table).toHaveAttribute('aria-rowcount', '1001');

    // Default sort is size, largest first.
    const largest = sortWorktrees(scan.worktrees, DEFAULT_SORT)[0]!;
    expect(firstBranch()).toContain(largest.branch ?? '');

    // Re-sorting by size flips the head of the list.
    await userEvent.click(
      within(screen.getByRole('columnheader', { name: /Size/ })).getByRole('button'),
    );
    const smallest = sortWorktrees(scan.worktrees, { key: 'size', direction: 'ascending' })[0]!;
    expect(firstBranch()).toContain(smallest.branch ?? '');

    // A filter that leaves 200 rows or fewer drops the windowing.
    const chip = within(screen.getByRole('group', { name: 'Filter' })).getByRole('button', {
      name: /^Uncommitted \d+$/,
    });
    const count = Number(/\d+$/.exec(chip.textContent ?? '')?.[0]);
    expect(count).toBeGreaterThan(0);
    expect(count).toBeLessThanOrEqual(VIRTUALIZE_ABOVE);
    await userEvent.click(chip);
    expect(screen.getByRole('table')).not.toHaveAttribute('aria-rowcount');
    expect(bodyRows()).toHaveLength(count);
  });

  it('selects through a windowed row and select-all spans every row, not just the visible ones', async () => {
    const { scan } = buildLargeScan(1000);
    mountLarge(scan);
    const removable = scan.worktrees.filter((item) => item.safety.removable);
    expect(removable.length).toBeGreaterThan(bodyRows().length);

    await userEvent.click(screen.getByRole('checkbox', { name: 'Select all worktrees' }));
    expect(useUiStore.getState().selection.worktrees.size).toBe(removable.length);

    await userEvent.click(screen.getByRole('checkbox', { name: 'Select all worktrees' }));
    expect(useUiStore.getState().selection.worktrees.size).toBe(0);
  });
});

describe('Docker tables: virtualization', () => {
  function renderVolumes(count: number): void {
    render(
      <VolumesTable
        rows={dockerRows('volume', count)}
        selection={new Set<ItemId>()}
        activeId={null}
        sort={DOCKER_SORT}
        now={0}
        onSort={noop}
        onToggleRow={noop}
        onToggleAll={noop}
        onActivate={noop}
      />,
    );
  }

  it('windows 1,000 volumes with header-inclusive row counts', () => {
    renderVolumes(1000);
    expect(screen.getByRole('table', { name: 'Volumes' })).toHaveAttribute('aria-rowcount', '1001');
    const rows = bodyRows();
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.length).toBeLessThan(60);
    expect(rows[0]).toHaveAttribute('aria-rowindex', '2');
  });

  it('does not window 200 volumes', () => {
    renderVolumes(VIRTUALIZE_ABOVE);
    expect(screen.getByRole('table', { name: 'Volumes' })).not.toHaveAttribute('aria-rowcount');
    expect(bodyRows()).toHaveLength(VIRTUALIZE_ABOVE);
  });

  it('windows containers too', () => {
    render(
      <ContainersTable
        rows={dockerRows('container', 500)}
        selection={new Set<ItemId>()}
        activeId={null}
        sort={DOCKER_SORT}
        now={0}
        onSort={noop}
        onToggleRow={noop}
        onToggleAll={noop}
        onActivate={noop}
      />,
    );
    expect(screen.getByRole('table', { name: 'Containers' })).toHaveAttribute(
      'aria-rowcount',
      '501',
    );
    expect(bodyRows().length).toBeLessThan(60);
  });
});
