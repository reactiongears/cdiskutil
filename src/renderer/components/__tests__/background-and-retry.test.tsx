import type { ReactNode } from 'react';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  CleanupPlan,
  CleanupRunResult,
  ExecResult,
  ScanProgress,
  ScanResult,
} from '@shared/contracts';
import { ClientProvider } from '../../ipc/client';
import { createFakeClient, type FakeClient } from '../../ipc/fake-client';
import { buildFixtureScan } from '../../ipc/fixtures';
import { useScanStore } from '../../state/scan-store';
import { useUiStore } from '../../state/ui-store';
import { ConfirmSheetHost } from '../confirm-sheet/confirm-sheet-host';
import { ScanProgressOverlay } from '../scan-progress-overlay';
import { Sidebar } from '../sidebar';

const ROOT = '/Users/mike/Documents/_dev';
const MERGED_A = `wt:${ROOT}/signjive/.claude/worktrees/feat-pdf-export`;
const MERGED_B = `wt:${ROOT}/signjive/.claude/worktrees/hotfix-1198-squash`;
const DIRTY = `wt:${ROOT}/signjive/.claude/worktrees/fix-auth-redirect`;
const DB_VOLUME = 'dk:volume:foundana_pgdata';
const DB_NAME = 'foundana_pgdata';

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
  vi.restoreAllMocks();
});

function ui(children: ReactNode): ReactNode {
  return <ClientProvider client={client}>{children}</ClientProvider>;
}

function progress(patch: Partial<ScanProgress> = {}): ScanProgress {
  return { phase: 'discover', repos: 0, worktrees: 0, bytes: 0, currentPath: null, ...patch };
}

describe('Continue in background', () => {
  function startScan(): void {
    useScanStore.setState({ status: 'running', progress: progress() });
  }

  it('hides the overlay, shows a sidebar indicator, and keeps updating it from scan:progress', async () => {
    const user = userEvent.setup();
    startScan();
    render(
      ui(
        <>
          <Sidebar />
          <ScanProgressOverlay />
        </>,
      ),
    );
    expect(screen.queryByRole('region', { name: 'Background scan' })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Continue in background' }));
    expect(useUiStore.getState().scanBackground).toBe(true);
    expect(screen.queryByRole('region', { name: 'Scan progress' })).not.toBeInTheDocument();
    const indicator = screen.getByRole('region', { name: 'Background scan' });
    expect(within(indicator).getByText('Finding repositories')).toBeVisible();

    act(() => {
      useScanStore.getState().setProgress(progress({ phase: 'git', repos: 4, worktrees: 9 }));
    });
    expect(within(indicator).getByText('Reading git state')).toBeVisible();
    expect(within(indicator).getByText(/4 repos · 9 worktrees/)).toBeVisible();
  });

  it('its Cancel calls scan:cancel', async () => {
    const user = userEvent.setup();
    const scanCancel = vi.spyOn(client, 'scanCancel');
    startScan();
    useUiStore.getState().setScanBackground(true);
    render(ui(<Sidebar />));

    const indicator = screen.getByRole('region', { name: 'Background scan' });
    await user.click(within(indicator).getByRole('button', { name: 'Cancel' }));
    expect(scanCancel).toHaveBeenCalledTimes(1);
    expect(within(indicator).getByRole('button', { name: 'Cancelling…' })).toBeDisabled();
  });

  it('the final result updates screens and removes the indicator', () => {
    startScan();
    useUiStore.getState().setScanBackground(true);
    render(ui(<Sidebar />));
    expect(screen.getByRole('region', { name: 'Background scan' })).toBeVisible();

    const scan: ScanResult = buildFixtureScan();
    act(() => {
      useScanStore.getState().setResult(scan);
    });
    expect(screen.queryByRole('region', { name: 'Background scan' })).not.toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: `Worktrees ${scan.worktrees.length}` }),
    ).toBeVisible();
  });

  it('is not rendered by the sidebar when the scan is in the foreground', () => {
    startScan();
    render(ui(<Sidebar />));
    expect(screen.queryByRole('region', { name: 'Background scan' })).not.toBeInTheDocument();
  });

  it('resets the flag when a new scan starts', () => {
    startScan();
    useUiStore.getState().setScanBackground(true);
    act(() => {
      useScanStore.getState().setResult(buildFixtureScan());
    });
    // The flag is only meaningful while running; the next scan starts in the foreground.
    act(() => {
      useScanStore.getState().setStarting();
    });
    expect(useUiStore.getState().scanBackground).toBe(false);

    render(
      ui(
        <>
          <Sidebar />
          <ScanProgressOverlay />
        </>,
      ),
    );
    expect(screen.getByRole('region', { name: 'Scan progress' })).toBeVisible();
    expect(screen.queryByRole('region', { name: 'Background scan' })).not.toBeInTheDocument();
  });
});

describe('Retry failed', () => {
  /** Two runs the test steps by hand, so results arrive exactly when it says. */
  function manualRuns(runIds: string[]) {
    const listeners = new Set<(result: CleanupRunResult) => void>();
    vi.spyOn(client, 'onCleanupResult').mockImplementation((listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    });
    vi.spyOn(client, 'onCleanupProgress').mockImplementation(() => () => undefined);
    const queue = [...runIds];
    const execute = vi.spyOn(client, 'cleanupExecute').mockImplementation(() => {
      const runId = queue.shift() ?? 'run-extra';
      return Promise.resolve({ ok: true as const, value: { runId } });
    });
    return {
      execute,
      finish: (runId: string, results: ExecResult[]) => {
        act(() => {
          for (const listener of listeners) {
            listener({ runId, results, worktreeFreedBytes: 0, dockerReclaimedBytes: 0 });
          }
        });
      },
    };
  }

  async function openSheet(itemIds: string[]): Promise<{ planId: string; plan: CleanupPlan }> {
    const created = await client.planCreate({ itemIds, action: 'remove' });
    if (!created.ok) throw new Error('plan:create failed');
    const got = await client.planGet(created.value.planId);
    if (!got.ok) throw new Error('plan:get failed');
    useUiStore.getState().openSheet({ source: 'queue', planId: created.value.planId });
    render(ui(<ConfirmSheetHost />));
    await screen.findByText(got.value.items[0]!.label);
    return { planId: created.value.planId, plan: got.value };
  }

  const deleteButton = (): HTMLElement =>
    screen.getByRole('button', { name: /^Delete \d+ items?$/ });

  it('re-plans only failed and partial items with the same action, resets controls, focuses Cancel, and needs a new token', async () => {
    const user = userEvent.setup();
    const runs = manualRuns(['run-1', 'run-2']);
    const planCreate = vi.spyOn(client, 'planCreate');
    const planConfirm = vi.spyOn(client, 'planConfirm');
    const { planId, plan } = await openSheet([MERGED_A, MERGED_B, DIRTY, DB_VOLUME]);
    const labelOf = (id: string): string => plan.items.find((item) => item.itemId === id)!.label;
    const controlLabel = (id: string, kind: 'override' | 'typed_confirm'): string =>
      plan.items
        .find((item) => item.itemId === id)!
        .requiredControls.find((control) => control.kind === kind)!.label;

    await user.click(screen.getByRole('checkbox', { name: controlLabel(DIRTY, 'override') }));
    await user.type(screen.getByLabelText(controlLabel(DB_VOLUME, 'typed_confirm')), DB_NAME);
    await user.click(deleteButton());
    await waitFor(() => {
      expect(useUiStore.getState().sheet?.phase).toBe('executing');
    });
    const firstToken = planConfirm.mock.results[0]!;
    runs.finish('run-1', [
      { itemId: MERGED_A, status: 'removed' },
      { itemId: MERGED_B, status: 'skipped_changed', reason: 'changed' },
      { itemId: DIRTY, status: 'failed', reason: 'command_failed', stderrSummary: 'busy' },
      { itemId: DB_VOLUME, status: 'partial' },
    ]);
    await waitFor(() => {
      expect(useUiStore.getState().sheet?.phase).toBe('result');
    });
    expect(
      within(screen.getByText(labelOf(MERGED_B)).closest('li')!).getByText(/Skipped/),
    ).toBeVisible();

    planCreate.mockClear();
    await user.click(screen.getByRole('button', { name: 'Retry failed' }));

    // Only the failed and partial items, same action, and a brand new plan.
    expect(planCreate).toHaveBeenCalledTimes(1);
    expect(planCreate).toHaveBeenCalledWith({ itemIds: [DIRTY, DB_VOLUME], action: 'remove' });
    await waitFor(() => {
      expect(useUiStore.getState().sheet).toMatchObject({ phase: 'review' });
    });
    const retryPlanId = useUiStore.getState().sheet!.planId;
    expect(retryPlanId).not.toBe(planId);

    // Back in Review: overrides unchecked, typed confirms cleared, focus on Cancel.
    const override = await screen.findByRole('checkbox', {
      name: controlLabel(DIRTY, 'override'),
    });
    expect(override).not.toBeChecked();
    expect(screen.getByLabelText(controlLabel(DB_VOLUME, 'typed_confirm'))).toHaveValue('');
    expect(screen.queryByText(labelOf(MERGED_A))).not.toBeInTheDocument();
    expect(screen.queryByText(labelOf(MERGED_B))).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus();
    expect(screen.queryByRole('button', { name: 'Retry failed' })).not.toBeInTheDocument();
    expect(runs.execute).toHaveBeenCalledTimes(1);

    // It needs a new confirmation: nothing runs until the user confirms again.
    await user.click(override);
    await user.type(screen.getByLabelText(controlLabel(DB_VOLUME, 'typed_confirm')), DB_NAME);
    await user.click(deleteButton());
    await waitFor(() => {
      expect(runs.execute).toHaveBeenCalledTimes(2);
    });
    expect(planConfirm).toHaveBeenCalledTimes(2);
    expect(planConfirm.mock.calls[1]![0].planId).toBe(retryPlanId);
    const secondToken = planConfirm.mock.results[1]!;
    const [first, second] = await Promise.all([firstToken.value, secondToken.value]);
    expect(first.ok && second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.value.confirmationToken).not.toBe(first.value.confirmationToken);
    }
    expect(runs.execute.mock.calls[1]![0].planId).toBe(retryPlanId);
    expect(runs.execute.mock.calls[1]![0].confirmationToken).not.toBe(
      runs.execute.mock.calls[0]![0].confirmationToken,
    );

    // The second run is followed as its own run.
    runs.finish('run-2', [
      { itemId: DIRTY, status: 'removed' },
      { itemId: DB_VOLUME, status: 'removed' },
    ]);
    await waitFor(() => {
      expect(useUiStore.getState().sheet?.phase).toBe('result');
    });
    expect(screen.queryByRole('button', { name: 'Retry failed' })).not.toBeInTheDocument();
  });

  it('does not re-plan a partly removed worktree: only the failed item is retried, and it succeeds', async () => {
    const user = userEvent.setup();
    const runs = manualRuns(['run-1', 'run-2']);
    const { plan } = await openSheet([MERGED_A, DIRTY]);
    const store = useUiStore.getState();
    store.addToQueue(
      plan.items.map((item) => ({
        itemId: item.itemId,
        label: item.label,
        sizeBytes: item.sizeBytes,
        override: false,
      })),
    );
    store.setSelection('worktrees', [MERGED_A, DIRTY]);
    await user.click(
      screen.getByRole('checkbox', {
        name: plan.items.find((item) => item.itemId === DIRTY)!.requiredControls[0]!.label,
      }),
    );
    await user.click(deleteButton());
    await waitFor(() => {
      expect(useUiStore.getState().sheet?.phase).toBe('executing');
    });
    runs.finish('run-1', [
      { itemId: MERGED_A, status: 'partial', reason: 'command_failed' },
      { itemId: DIRTY, status: 'failed', reason: 'command_failed' },
    ]);
    await waitFor(() => {
      expect(useUiStore.getState().sheet?.phase).toBe('result');
    });
    // Main dropped the partly removed worktree; the renderer drops it too.
    expect([...useUiStore.getState().cleanupQueue.keys()]).toEqual([DIRTY]);
    expect([...useUiStore.getState().selection.worktrees]).toEqual([DIRTY]);

    const planCreate = vi.spyOn(client, 'planCreate');
    await user.click(screen.getByRole('button', { name: 'Retry failed' }));
    expect(planCreate).toHaveBeenCalledTimes(1);
    expect(planCreate).toHaveBeenCalledWith({ itemIds: [DIRTY], action: 'remove' });
    await waitFor(() => {
      expect(useUiStore.getState().sheet).toMatchObject({ phase: 'review' });
    });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('offers no retry when nothing failed or was partly removed', async () => {
    const user = userEvent.setup();
    const runs = manualRuns(['run-1']);
    await openSheet([MERGED_A, MERGED_B]);
    await user.click(deleteButton());
    await waitFor(() => {
      expect(useUiStore.getState().sheet?.phase).toBe('executing');
    });
    runs.finish('run-1', [
      { itemId: MERGED_A, status: 'removed' },
      { itemId: MERGED_B, status: 'skipped_changed', reason: 'changed' },
    ]);
    await waitFor(() => {
      expect(useUiStore.getState().sheet?.phase).toBe('result');
    });
    expect(screen.queryByRole('button', { name: 'Retry failed' })).not.toBeInTheDocument();
  });

  it('shows an inline error and stays in Result when plan:create fails', async () => {
    const user = userEvent.setup();
    const runs = manualRuns(['run-1']);
    const { planId } = await openSheet([MERGED_A]);
    await user.click(deleteButton());
    await waitFor(() => {
      expect(useUiStore.getState().sheet?.phase).toBe('executing');
    });
    runs.finish('run-1', [{ itemId: MERGED_A, status: 'failed', reason: 'command_failed' }]);
    await waitFor(() => {
      expect(useUiStore.getState().sheet?.phase).toBe('result');
    });

    vi.spyOn(client, 'planCreate').mockResolvedValueOnce({
      ok: false,
      error: { code: 'INTERNAL', message: 'Could not plan.' },
    });
    await user.click(screen.getByRole('button', { name: 'Retry failed' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not plan.');
    expect(useUiStore.getState().sheet).toMatchObject({ planId, phase: 'result' });
    expect(screen.getByRole('button', { name: 'Retry failed' })).toBeEnabled();
  });
});
