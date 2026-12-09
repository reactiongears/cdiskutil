import type { ReactNode } from 'react';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  CleanupPlan,
  CleanupProgress,
  CleanupRunResult,
  ExecResult,
  IpcResult,
} from '@shared/contracts';
import { formatBytes } from '@lib/format/format';
import { ClientProvider } from '../../../ipc/client';
import { createFakeClient, type FakeClient } from '../../../ipc/fake-client';
import type { CleanupScenario } from '../../../ipc/scenarios';
import { useUiStore, type QueueEntry } from '../../../state/ui-store';
import { ConfirmSheetHost } from '../confirm-sheet-host';
import { planErrorView } from '../plan-errors';
import { rememberPlan } from '../plan-registry';

const ROOT = '/Users/mike/Documents/_dev';
const MERGED_A = `wt:${ROOT}/signjive/.claude/worktrees/feat-pdf-export`;
const MERGED_B = `wt:${ROOT}/signjive/.claude/worktrees/hotfix-1198-squash`;
const BUILD_CACHE = 'dk:action:builder-prune';

const initialUi = useUiStore.getState();
const labels = new Map<string, string>();
let client: FakeClient;

beforeEach(() => {
  useUiStore.setState(initialUi, true);
  client = createFakeClient();
});

afterEach(() => {
  client.dispose();
  vi.restoreAllMocks();
});

function ui(children: ReactNode): ReactNode {
  return <ClientProvider client={client}>{children}</ClientProvider>;
}

function useScenario(cleanup: CleanupScenario): void {
  client.dispose();
  client = createFakeClient({ cleanup });
}

async function loadPlan(itemIds: string[]): Promise<{ planId: string; plan: CleanupPlan }> {
  const created = await client.planCreate({ itemIds, action: 'remove' });
  if (!created.ok) throw new Error(`plan:create failed: ${created.error.code}`);
  const got = await client.planGet(created.value.planId);
  if (!got.ok) throw new Error(`plan:get failed: ${got.error.code}`);
  return { planId: created.value.planId, plan: got.value };
}

/** Puts the items in the queue and selection, as the screens would have. */
function queueItems(plan: CleanupPlan): void {
  const entries: QueueEntry[] = plan.items.map((item) => ({
    itemId: item.itemId,
    label: item.label,
    sizeBytes: item.sizeBytes,
    override: false,
  }));
  const store = useUiStore.getState();
  store.addToQueue(entries);
  store.setSelection(
    'worktrees',
    plan.items.filter((item) => item.kind === 'worktree').map((item) => item.itemId),
  );
  store.setSelection(
    'docker',
    plan.items.filter((item) => item.kind !== 'worktree').map((item) => item.itemId),
  );
}

async function openSheet(
  itemIds: string[],
  options: { phase?: 'executing' } = {},
): Promise<CleanupPlan> {
  const { planId, plan } = await loadPlan(itemIds);
  queueItems(plan);
  for (const item of plan.items) labels.set(item.itemId, item.label);
  useUiStore.getState().openSheet({ source: 'queue', planId });
  if (options.phase) useUiStore.getState().setSheetPhase(options.phase);
  render(ui(<ConfirmSheetHost />));
  if (!options.phase) await screen.findByText(plan.items[0]!.label);
  return plan;
}

const dialog = (): HTMLElement => screen.getByRole('dialog');
const deleteButton = (): HTMLElement => screen.getByRole('button', { name: /^Delete \d+ items?$/ });
const heading = (): HTMLElement => within(dialog()).getByRole('heading', { level: 2 });
const announcer = (): HTMLElement => screen.getByTestId('sheet-announcer');
const rowOf = (itemId: string): HTMLElement => screen.getByText(labels.get(itemId)!).closest('li')!;

/** A run the test steps by hand: events are emitted exactly when the test says so. */
function manualRun(runId = 'run-1') {
  const progressListeners = new Set<(progress: CleanupProgress) => void>();
  const resultListeners = new Set<(result: CleanupRunResult) => void>();
  const calls: string[] = [];
  vi.spyOn(client, 'onCleanupProgress').mockImplementation((listener) => {
    calls.push('subscribe:progress');
    progressListeners.add(listener);
    return () => {
      progressListeners.delete(listener);
    };
  });
  vi.spyOn(client, 'onCleanupResult').mockImplementation((listener) => {
    calls.push('subscribe:result');
    resultListeners.add(listener);
    return () => {
      resultListeners.delete(listener);
    };
  });
  const execute = vi.spyOn(client, 'cleanupExecute').mockImplementation(() => {
    calls.push('execute');
    return Promise.resolve({ ok: true as const, value: { runId } });
  });
  const cancel = vi
    .spyOn(client, 'cleanupCancel')
    .mockResolvedValue({ ok: true, value: { cancelled: true } });

  const emitProgress = (itemId: string, state: CleanupProgress['state']): void => {
    for (const listener of progressListeners) listener({ runId, itemId, state });
  };
  const emitResult = (results: ExecResult[], worktreeFreedBytes = 0, dockerReclaimedBytes = 0) => {
    for (const listener of resultListeners) {
      listener({ runId, results, worktreeFreedBytes, dockerReclaimedBytes });
    }
  };
  return {
    runId,
    calls,
    execute,
    cancel,
    progress: (itemId: string, state: CleanupProgress['state']) => {
      act(() => {
        emitProgress(itemId, state);
      });
    },
    finish: (results: ExecResult[], worktreeFreedBytes = 0, dockerReclaimedBytes = 0) => {
      act(() => {
        emitResult(results, worktreeFreedBytes, dockerReclaimedBytes);
      });
    },
    emitProgress,
    emitResult,
  };
}

async function startRun(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  await user.click(deleteButton());
  await waitFor(() => {
    expect(useUiStore.getState().sheet?.phase).not.toBe('review');
  });
}

describe('subscriptions and reattaching', () => {
  it('subscribes before cleanup:execute, and loses nothing a synchronous fake emits during it', async () => {
    const user = userEvent.setup();
    const run = manualRun();
    run.execute.mockImplementation(() => {
      run.calls.push('execute');
      // Everything arrives before the call resolves, as a fake that emits synchronously would.
      run.emitProgress(MERGED_A, 'running');
      run.emitProgress(MERGED_A, 'removed');
      run.emitResult(
        [{ itemId: MERGED_A, status: 'removed', measuredFreedBytes: 10_000_000 }],
        10_000_000,
      );
      return Promise.resolve({ ok: true as const, value: { runId: run.runId } });
    });
    await openSheet([MERGED_A]);
    expect(run.calls.slice(0, 2)).toEqual(['subscribe:progress', 'subscribe:result']);

    await startRun(user);
    expect(run.calls.indexOf('execute')).toBeGreaterThan(run.calls.indexOf('subscribe:result'));
    expect(
      await screen.findByRole('heading', { level: 2, name: 'Cleanup finished' }),
    ).toBeVisible();
    expect(within(rowOf(MERGED_A)).getByText('Removed')).toBeVisible();
  });

  it('reattaches to the active run through cleanup:current when it mounts mid-run', async () => {
    const run = manualRun('run-9');
    vi.spyOn(client, 'cleanupCurrent').mockResolvedValue({
      ok: true,
      value: {
        runId: 'run-9',
        progress: [
          { runId: 'run-9', itemId: MERGED_A, state: 'removed' },
          { runId: 'run-9', itemId: MERGED_B, state: 'running' },
        ],
      },
    });
    await openSheet([MERGED_A, MERGED_B], { phase: 'executing' });

    await waitFor(() => {
      expect(heading()).toHaveTextContent('Deleting 2 items…');
      expect(within(rowOf(MERGED_A)).getByText('Removed')).toBeVisible();
    });
    expect(within(rowOf(MERGED_B)).getByText('Deleting…')).toBeVisible();

    run.finish([
      { itemId: MERGED_A, status: 'removed' },
      { itemId: MERGED_B, status: 'removed' },
    ]);
    expect(
      await screen.findByRole('heading', { level: 2, name: 'Cleanup finished' }),
    ).toBeVisible();
    expect(useUiStore.getState().sheet?.phase).toBe('result');
  });

  it('says the outcome is unknown when the run ended while the sheet was away', async () => {
    manualRun();
    vi.spyOn(client, 'cleanupCurrent').mockResolvedValue({ ok: true, value: null });
    await openSheet([MERGED_A], { phase: 'executing' });
    await waitFor(() => {
      expect(
        within(screen.getByRole('region', { name: 'Cleanup progress' })).getByText(
          /no longer running/,
        ),
      ).toBeVisible();
    });
    expect(screen.getByRole('button', { name: 'Rescan' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Close' })).toBeVisible();
  });
});

describe('executing', () => {
  it('shows each item as text plus an icon, never colour alone', async () => {
    const user = userEvent.setup();
    const run = manualRun();
    await openSheet([MERGED_A, MERGED_B]);
    await startRun(user);

    expect(heading()).toHaveTextContent('Deleting 2 items…');
    expect(within(rowOf(MERGED_A)).getByText('Waiting')).toBeVisible();

    run.progress(MERGED_A, 'running');
    const running = within(rowOf(MERGED_A)).getByText('Deleting…');
    expect(running.querySelector('[aria-hidden="true"]')).not.toBeNull();

    run.progress(MERGED_A, 'removed');
    run.progress(MERGED_B, 'failed');
    expect(within(rowOf(MERGED_A)).getByText('Removed')).toBeVisible();
    expect(within(rowOf(MERGED_B)).getByText('Failed')).toBeVisible();
    expect(screen.getByText('2 of 2 finished')).toBeVisible();
  });

  it('cannot be closed: Esc, the backdrop and a forced close event all leave it open', async () => {
    const user = userEvent.setup();
    manualRun();
    await openSheet([MERGED_A]);
    await startRun(user);

    await user.keyboard('{Escape}');
    const cancelEvent = new Event('cancel', { cancelable: true });
    act(() => {
      dialog().dispatchEvent(cancelEvent);
    });
    expect(cancelEvent.defaultPrevented).toBe(true);
    await user.click(dialog());
    expect(useUiStore.getState().sheet).not.toBeNull();

    act(() => {
      (dialog() as HTMLDialogElement).close();
    });
    await waitFor(() => {
      expect(dialog()).toHaveAttribute('open');
    });
    expect(useUiStore.getState().sheet?.phase).toBe('executing');
  });

  it('leaves Cancel as the only enabled control', async () => {
    const user = userEvent.setup();
    manualRun();
    await openSheet([MERGED_A]);
    await startRun(user);

    const buttons = within(dialog()).getAllByRole('button');
    const enabled = buttons.filter((button) => !(button as HTMLButtonElement).disabled);
    expect(enabled.map((button) => button.textContent)).toEqual(['Cancel']);
    expect(within(dialog()).queryByRole('checkbox')).not.toBeInTheDocument();
  });

  it('Cancel calls cleanup:cancel, shows Cancelling…, and the rest render as skipped (cancelled)', async () => {
    const user = userEvent.setup();
    const run = manualRun();
    await openSheet([MERGED_A, MERGED_B]);
    await startRun(user);
    run.progress(MERGED_A, 'running');

    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    const cancelling = screen.getByRole('button', { name: 'Cancelling…' });
    expect(cancelling).toBeDisabled();
    expect(run.cancel).toHaveBeenCalledTimes(1);
    expect(announcer()).toHaveTextContent(/Cancelling/);

    run.progress(MERGED_A, 'removed');
    run.progress(MERGED_B, 'skipped_cancelled');
    expect(within(rowOf(MERGED_B)).getByText('Skipped (cancelled)')).toBeVisible();

    run.finish([
      { itemId: MERGED_A, status: 'removed' },
      { itemId: MERGED_B, status: 'skipped_cancelled', reason: 'cancelled' },
    ]);
    expect(await screen.findByRole('heading', { level: 2, name: 'Cleanup stopped' })).toBeVisible();
    expect(within(rowOf(MERGED_B)).getByText('Skipped (cancelled)')).toBeVisible();
  });

  it('moves focus to the Executing heading, then to the Result heading', async () => {
    const user = userEvent.setup();
    const run = manualRun();
    await openSheet([MERGED_A]);
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus();

    await startRun(user);
    await waitFor(() => {
      expect(heading()).toHaveFocus();
    });
    expect(heading()).toHaveTextContent('Deleting 1 item…');

    run.finish([{ itemId: MERGED_A, status: 'removed', measuredFreedBytes: 5 }], 5);
    await waitFor(() => {
      expect(heading()).toHaveTextContent('Cleanup finished');
    });
    expect(heading()).toHaveFocus();
  });

  it('announces through an aria-live region that was mounted before the change', async () => {
    const user = userEvent.setup();
    const run = manualRun();
    await openSheet([MERGED_A]);
    const region = announcer();
    expect(region).toHaveAttribute('aria-live', 'polite');
    expect(region).toHaveTextContent('');

    await startRun(user);
    expect(announcer()).toBe(region);
    expect(region).toHaveTextContent('Deleting 1 item.');

    run.finish([{ itemId: MERGED_A, status: 'removed' }]);
    expect(announcer()).toBe(region);
    expect(region).toHaveTextContent('Cleanup finished: 1 removed.');
  });
});

describe('result', () => {
  it('shows measured worktree bytes and no Docker sentence when no Docker item ran', async () => {
    const user = userEvent.setup();
    const run = manualRun();
    await openSheet([MERGED_A, MERGED_B]);
    await startRun(user);
    run.finish(
      [
        { itemId: MERGED_A, status: 'removed', measuredFreedBytes: 1_200_000_000 },
        { itemId: MERGED_B, status: 'removed', measuredFreedBytes: 300_000_000 },
      ],
      1_500_000_000,
    );

    expect(
      await screen.findByText(`Freed ${formatBytes(1_500_000_000)} from worktrees.`),
    ).toBeVisible();
    expect(screen.queryByText(/Docker reclaimed/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Close' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Rescan' })).toBeEnabled();
  });

  it('adds the Docker-VM sentence when a Docker item ran', async () => {
    const user = userEvent.setup();
    const run = manualRun();
    await openSheet([MERGED_A, BUILD_CACHE]);
    await startRun(user);
    run.finish(
      [
        { itemId: MERGED_A, status: 'removed', measuredFreedBytes: 400_000_000 },
        { itemId: BUILD_CACHE, status: 'removed', measuredFreedBytes: 2_000_000_000 },
      ],
      400_000_000,
      2_000_000_000,
    );
    expect(
      await screen.findByText(
        `Docker reclaimed ${formatBytes(2_000_000_000)} inside its VM; macOS gets the space back after Docker Desktop compacts its disk.`,
      ),
    ).toBeVisible();
    expect(screen.getByText(`Freed ${formatBytes(400_000_000)} from worktrees.`)).toBeVisible();
  });

  it('explains a partial item: the worktree went, the branch stayed', async () => {
    const user = userEvent.setup();
    const run = manualRun();
    await openSheet([MERGED_A]);
    await startRun(user);
    run.finish(
      [
        {
          itemId: MERGED_A,
          status: 'partial',
          reason: 'command_failed',
          stderrSummary: 'error: the branch is not fully merged',
        },
      ],
      800_000,
    );
    await screen.findByRole('heading', { level: 2, name: 'Cleanup finished' });
    const item = rowOf(MERGED_A);
    expect(within(item).getByText('Partly removed')).toBeVisible();
    expect(item).toHaveTextContent('The worktree was removed, but its branch was kept.');
    expect(item).toHaveTextContent('error: the branch is not fully merged');
  });

  it('drops a partly removed worktree from the queue and selection, and keeps a failed one', async () => {
    const user = userEvent.setup();
    const run = manualRun();
    await openSheet([MERGED_A, MERGED_B]);
    await startRun(user);
    run.finish([
      { itemId: MERGED_A, status: 'partial', reason: 'command_failed' },
      { itemId: MERGED_B, status: 'failed', reason: 'command_failed' },
    ]);
    await screen.findByRole('heading', { level: 2, name: 'Cleanup finished' });
    const state = useUiStore.getState();
    expect([...state.cleanupQueue.keys()]).toEqual([MERGED_B]);
    expect([...state.selection.worktrees]).toEqual([MERGED_B]);
    expect(state.notices).toHaveLength(0);
    // The result view still says what happened to the partly removed worktree.
    expect(within(rowOf(MERGED_A)).getByText('Partly removed')).toBeVisible();
    expect(rowOf(MERGED_A)).toHaveTextContent('The worktree was removed, but its branch was kept.');
  });

  it('keeps a partly cleared worktree queued when the action was clear_build_dirs', async () => {
    const user = userEvent.setup();
    const run = manualRun();
    const { planId, plan } = await loadPlan([MERGED_A]);
    queueItems(plan);
    for (const item of plan.items) labels.set(item.itemId, item.label);
    rememberPlan(planId, { itemIds: [MERGED_A], action: 'clear_build_dirs' });
    useUiStore.getState().openSheet({ source: 'queue', planId });
    render(ui(<ConfirmSheetHost />));
    await screen.findByText(plan.items[0]!.label);
    await startRun(user);
    run.finish([{ itemId: MERGED_A, status: 'partial', reason: 'command_failed' }]);
    await screen.findByRole('heading', { level: 2, name: 'Cleanup finished' });
    expect([...useUiStore.getState().cleanupQueue.keys()]).toEqual([MERGED_A]);
    expect(screen.getByRole('button', { name: 'Retry failed' })).toBeVisible();
    expect(rowOf(MERGED_A)).not.toHaveTextContent('The worktree was removed');
  });

  it('removes removed and already_gone ids from the queue and selection, silently', async () => {
    const user = userEvent.setup();
    const run = manualRun();
    await openSheet([MERGED_A, MERGED_B]);
    await startRun(user);
    run.finish([
      { itemId: MERGED_A, status: 'removed' },
      { itemId: MERGED_B, status: 'already_gone' },
    ]);
    await screen.findByRole('heading', { level: 2, name: 'Cleanup finished' });
    const state = useUiStore.getState();
    expect(state.cleanupQueue.size).toBe(0);
    expect(state.selection.worktrees.size).toBe(0);
    expect(state.notices).toHaveLength(0);
  });

  it('with a failing item, shows its stderr summary and leaves it queued and selected', async () => {
    const user = userEvent.setup();
    useScenario('failed');
    await openSheet([MERGED_A, MERGED_B]);
    await startRun(user);

    expect(
      await screen.findByRole('heading', { level: 2, name: 'Cleanup finished' }),
    ).toBeVisible();
    const failedRow = rowOf(MERGED_A);
    expect(within(failedRow).getByText('Failed')).toBeVisible();
    expect(failedRow).toHaveTextContent('error: simulated failure: the directory is busy');
    expect(within(rowOf(MERGED_B)).getByText('Removed')).toBeVisible();

    const state = useUiStore.getState();
    expect([...state.cleanupQueue.keys()]).toEqual([MERGED_A]);
    expect([...state.selection.worktrees]).toEqual([MERGED_A]);
    expect(state.notices).toHaveLength(0);
  });

  it('with a skipped_changed item, shows the reason and leaves it queued', async () => {
    const user = userEvent.setup();
    useScenario('skipped_changed');
    await openSheet([MERGED_A, MERGED_B]);
    await startRun(user);

    expect(
      await screen.findByRole('heading', { level: 2, name: 'Cleanup finished' }),
    ).toBeVisible();
    expect(
      within(rowOf(MERGED_A)).getByText('Skipped (it changed since the plan was made)'),
    ).toBeVisible();
    expect([...useUiStore.getState().cleanupQueue.keys()]).toEqual([MERGED_A]);
  });

  it('runs end to end on the fake: worktree bytes are what main measured', async () => {
    const user = userEvent.setup();
    const plan = await openSheet([MERGED_A, BUILD_CACHE]);
    await startRun(user);
    await screen.findByRole('heading', { level: 2, name: 'Cleanup finished' });

    const worktree = plan.items.find((item) => item.itemId === MERGED_A)!;
    const docker = plan.items.find((item) => item.itemId === BUILD_CACHE)!;
    expect(
      screen.getByText(`Freed ${formatBytes(worktree.sizeBytes ?? 0)} from worktrees.`),
    ).toBeVisible();
    expect(
      screen.getByText(
        new RegExp(`^Docker reclaimed ${formatBytes(docker.reclaimableBytes ?? 0)} `),
      ),
    ).toBeVisible();
    expect(useUiStore.getState().cleanupQueue.size).toBe(0);
  });

  it('Close ends the sheet', async () => {
    const user = userEvent.setup();
    const run = manualRun();
    await openSheet([MERGED_A]);
    await startRun(user);
    run.finish([{ itemId: MERGED_A, status: 'removed' }]);
    await user.click(await screen.findByRole('button', { name: 'Close' }));
    expect(useUiStore.getState().sheet).toBeNull();
  });

  it('Rescan starts a forced scan', async () => {
    const user = userEvent.setup();
    const run = manualRun();
    const scanStart = vi.spyOn(client, 'scanStart');
    await openSheet([MERGED_A]);
    await startRun(user);
    run.finish([{ itemId: MERGED_A, status: 'removed' }]);
    await user.click(await screen.findByRole('button', { name: 'Rescan' }));
    expect(scanStart).toHaveBeenCalledWith({ force: true });
    expect(useUiStore.getState().sheet).toBeNull();
  });
});

describe('execute errors', () => {
  it.each(['BUSY', 'TOKEN_INVALID'] as const)(
    'returns to Review with its alert when cleanup:execute fails with %s',
    async (code) => {
      const user = userEvent.setup();
      const run = manualRun();
      run.execute.mockResolvedValue({
        ok: false,
        error: { code, message: 'raw', retryable: true },
      } satisfies IpcResult<{ runId: string }>);
      await openSheet([MERGED_A]);
      await user.click(deleteButton());

      expect(await screen.findByRole('alert')).toHaveTextContent(
        planErrorView({ code, message: '' }).text,
      );
      expect(useUiStore.getState().sheet?.phase).toBe('review');
      expect(screen.queryByRole('heading', { name: /^Cleanup/ })).not.toBeInTheDocument();
      expect(useUiStore.getState().cleanupQueue.size).toBe(1);
      expect(deleteButton()).toBeEnabled();
    },
  );
});

describe('confirming again in the same sheet instance', () => {
  it('is not ignored after a previous run finished', async () => {
    const user = userEvent.setup();
    const run = manualRun();
    await openSheet([MERGED_A]);
    await startRun(user);
    run.finish([{ itemId: MERGED_A, status: 'removed' }]);
    await screen.findByRole('heading', { level: 2, name: 'Cleanup finished' });
    expect(run.execute).toHaveBeenCalledTimes(1);

    // The same sheet instance returns to Review (the plan is unchanged).
    act(() => {
      useUiStore.getState().setSheetPhase('review');
    });
    await user.click(await screen.findByRole('button', { name: /^Delete \d+ items?$/ }));
    await waitFor(() => {
      expect(run.execute).toHaveBeenCalledTimes(2);
    });
  });
});
