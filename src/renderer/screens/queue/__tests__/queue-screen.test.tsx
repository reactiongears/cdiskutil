import type { ReactNode } from 'react';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { formatBytes } from '@lib/format/format';
import { ClientProvider } from '../../../ipc/client';
import { createFakeClient, type FakeClient } from '../../../ipc/fake-client';
import { buildFixtureScan } from '../../../ipc/fixtures';
import { useScanStore } from '../../../state/scan-store';
import { useUiStore } from '../../../state/ui-store';
import { recallPlan } from '../../../components/confirm-sheet/plan-registry';
import { QueueScreen } from '../queue-screen';

const initialUi = useUiStore.getState();
const initialScan = useScanStore.getState();
let client: FakeClient;

const ROOT = '/Users/mike/Documents/_dev';
const SAFE = `wt:${ROOT}/signjive/.claude/worktrees/feat-pdf-export`;
const REVIEW = `wt:${ROOT}/signjive/.claude/worktrees/fix-auth-redirect`;
const KEEP_IMAGE = 'dk:image:5d2c7e8f1a09';

beforeEach(() => {
  useUiStore.setState(initialUi, true);
  useScanStore.setState(initialScan, true);
  client = createFakeClient();
});

afterEach(() => {
  client.dispose();
  vi.restoreAllMocks();
});

function ui(children: ReactNode): ReactNode {
  return <ClientProvider client={client}>{children}</ClientProvider>;
}

function seedQueue(): void {
  const scan = buildFixtureScan();
  useScanStore.setState({ result: scan, status: 'ready', scannedAt: scan.scannedAt });
  useUiStore.getState().addToQueue([
    {
      itemId: SAFE,
      label: 'signjive · feat-pdf-export',
      sizeBytes: 18_400_000_000,
      override: false,
    },
    {
      itemId: REVIEW,
      label: 'signjive · fix-auth-redirect',
      sizeBytes: 6_400_000_000,
      override: false,
    },
    { itemId: KEEP_IMAGE, label: 'signjive-web:latest', sizeBytes: null, override: false },
  ]);
}

describe('QueueScreen', () => {
  it('shows an empty state and disables Review and delete when the queue is empty', () => {
    render(ui(<QueueScreen />));
    expect(screen.getByRole('heading', { level: 1, name: 'Cleanup queue' })).toBeVisible();
    expect(screen.getByText('Your cleanup queue is empty')).toBeVisible();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Review and delete' })).toBeDisabled();
  });

  it('lists each entry with its kind, verdict badge, size and a remove button', () => {
    seedQueue();
    render(ui(<QueueScreen />));

    const rows = within(screen.getByRole('table')).getAllByRole('row').slice(1);
    expect(rows).toHaveLength(3);

    const safe = rows[0]!;
    expect(within(safe).getByRole('rowheader')).toHaveTextContent('signjive · feat-pdf-export');
    expect(within(safe).getByText('Worktree')).toBeVisible();
    expect(within(safe).getByText('Safe')).toBeVisible();
    expect(within(safe).getByText(formatBytes(18_400_000_000, { upTo: true }))).toBeVisible();

    expect(within(rows[1]!).getByText('Review')).toBeVisible();
    expect(within(rows[2]!).getByText('Docker image')).toBeVisible();
    expect(within(rows[2]!).getByText('Keep')).toBeVisible();

    expect(
      screen.getByText(`3 items · ${formatBytes(18_400_000_000 + 6_400_000_000, { upTo: true })}`),
    ).toBeVisible();
    expect(screen.getByRole('button', { name: 'Review and delete' })).toBeEnabled();
  });

  it('removes an entry from the queue', async () => {
    const user = userEvent.setup();
    seedQueue();
    render(ui(<QueueScreen />));

    await user.click(
      screen.getByRole('button', { name: 'Remove signjive · feat-pdf-export from the queue' }),
    );
    expect(useUiStore.getState().cleanupQueue.has(SAFE)).toBe(false);
    expect(screen.queryByText('signjive · feat-pdf-export')).not.toBeInTheDocument();
    expect(useUiStore.getState().cleanupQueue.size).toBe(2);
  });

  it('creates a plan for the queue ids and opens the sheet', async () => {
    const user = userEvent.setup();
    const planCreate = vi.spyOn(client, 'planCreate');
    seedQueue();
    render(ui(<QueueScreen />));

    await user.click(screen.getByRole('button', { name: 'Review and delete' }));
    await waitFor(() => {
      expect(useUiStore.getState().sheet).not.toBeNull();
    });
    expect(planCreate).toHaveBeenCalledWith({
      itemIds: [SAFE, REVIEW, KEEP_IMAGE],
      action: 'remove',
    });
    const sheet = useUiStore.getState().sheet!;
    expect(sheet).toMatchObject({ source: 'queue', phase: 'review', stale: false });
    expect(recallPlan(sheet.planId)).toEqual({
      itemIds: [SAFE, REVIEW, KEEP_IMAGE],
      action: 'remove',
    });
    // The queue itself is untouched by opening the sheet.
    expect(useUiStore.getState().cleanupQueue.size).toBe(3);
  });

  it("'Also delete merged branches' asks for remove_with_branch", async () => {
    const user = userEvent.setup();
    const planCreate = vi.spyOn(client, 'planCreate');
    seedQueue();
    render(ui(<QueueScreen />));

    const toggle = screen.getByRole('checkbox', { name: 'Also delete merged branches' });
    expect(toggle).not.toBeChecked();
    await user.click(toggle);
    await user.click(screen.getByRole('button', { name: 'Review and delete' }));
    await waitFor(() => {
      expect(useUiStore.getState().sheet).not.toBeNull();
    });
    expect(planCreate).toHaveBeenCalledWith({
      itemIds: [SAFE, REVIEW, KEEP_IMAGE],
      action: 'remove_with_branch',
    });
    expect(recallPlan(useUiStore.getState().sheet!.planId)?.action).toBe('remove_with_branch');
  });

  it('shows an alert and opens no sheet when plan:create fails', async () => {
    const user = userEvent.setup();
    vi.spyOn(client, 'planCreate').mockResolvedValue({
      ok: false,
      error: { code: 'NOT_FOUND', message: 'Item wt:/x is not in the current scan.' },
    });
    seedQueue();
    render(ui(<QueueScreen />));

    await user.click(screen.getByRole('button', { name: 'Review and delete' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Item wt:/x is not in the current scan.');
    expect(useUiStore.getState().sheet).toBeNull();
    expect(screen.getByRole('button', { name: 'Review and delete' })).toBeEnabled();
  });

  it('sends one plan:create on a double click', async () => {
    const user = userEvent.setup();
    const planCreate = vi.spyOn(client, 'planCreate');
    seedQueue();
    render(ui(<QueueScreen />));

    await user.dblClick(screen.getByRole('button', { name: 'Review and delete' }));
    await waitFor(() => {
      expect(useUiStore.getState().sheet).not.toBeNull();
    });
    expect(planCreate).toHaveBeenCalledTimes(1);
  });
});
