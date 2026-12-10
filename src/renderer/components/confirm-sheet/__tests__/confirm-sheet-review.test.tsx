import type { ReactNode } from 'react';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CleanupAction, CleanupPlan, ErrorCode, IpcResult } from '@shared/contracts';
import { DELETE_DISCLAIMER } from '@shared/contracts';
import { displayArgv } from '@lib/format/display-argv';
import { formatBytes } from '@lib/format/format';
import { ClientProvider } from '../../../ipc/client';
import { createFakeClient, type FakeClient } from '../../../ipc/fake-client';
import { useUiStore } from '../../../state/ui-store';
import { ConfirmSheetHost } from '../confirm-sheet-host';
import { CHAT_SOURCE_LINE, STALE_PLAN_TEXT } from '../confirm-sheet';
import { planErrorView } from '../plan-errors';

const ROOT = '/Users/mike/Documents/_dev';
const MERGED_A = `wt:${ROOT}/signjive/.claude/worktrees/feat-pdf-export`;
const MERGED_B = `wt:${ROOT}/signjive/.claude/worktrees/hotfix-1198-squash`;
const DIRTY = `wt:${ROOT}/signjive/.claude/worktrees/fix-auth-redirect`;
const SPACED = `wt:${ROOT}/jema-move/.claude/worktrees/city fresno`;
const DB_VOLUME = 'dk:volume:foundana_pgdata';
const DB_NAME = 'foundana_pgdata';
const BUILD_CACHE = 'dk:action:builder-prune';
const IN_USE_IMAGE = 'dk:image:5d2c7e8f1a09';

const initialUi = useUiStore.getState();
let client: FakeClient;

beforeEach(() => {
  useUiStore.setState(initialUi, true);
  client = createFakeClient();
});

afterEach(() => {
  client.dispose();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function ui(children: ReactNode): ReactNode {
  return <ClientProvider client={client}>{children}</ClientProvider>;
}

async function createPlan(itemIds: string[], action: CleanupAction = 'remove'): Promise<string> {
  const created = await client.planCreate({ itemIds, action });
  if (!created.ok) throw new Error(`plan:create failed: ${created.error.code}`);
  return created.value.planId;
}

async function loadPlan(planId: string): Promise<CleanupPlan> {
  const result = await client.planGet(planId);
  if (!result.ok) throw new Error(`plan:get failed: ${result.error.code}`);
  return result.value;
}

/** Creates a plan, opens the sheet over it, and waits for the items to load. */
async function openSheet(
  itemIds: string[],
  options: { action?: CleanupAction; source?: 'queue' | 'chat' | 'direct' } = {},
): Promise<{ planId: string; plan: CleanupPlan }> {
  const planId = await createPlan(itemIds, options.action);
  const plan = await loadPlan(planId);
  useUiStore.getState().openSheet({ source: options.source ?? 'queue', planId });
  render(ui(<ConfirmSheetHost />));
  await screen.findByText(plan.items[0]!.label);
  return { planId, plan };
}

const dialog = (): HTMLElement => screen.getByRole('dialog');
const deleteButton = (): HTMLElement =>
  screen.getByRole('button', { name: /^(Delete \d+ items?|Deleting…)$/ });
const header = (): string => within(dialog()).getByRole('heading', { level: 2 }).textContent ?? '';

describe('ConfirmSheet dialog behaviour', () => {
  it('is a modal dialog with initial focus on Cancel', async () => {
    await openSheet([MERGED_A, MERGED_B]);
    expect(dialog()).toHaveAttribute('aria-modal', 'true');
    expect(dialog()).toHaveAttribute('open');
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus();
    expect(dialog()).toHaveAccessibleName(header());
  });

  it('shows a skeleton while the plan loads, with Cancel already focused', async () => {
    const planId = await createPlan([MERGED_A]);
    const plan = await loadPlan(planId);
    let release: (value: IpcResult<CleanupPlan>) => void = () => undefined;
    vi.spyOn(client, 'planGet').mockImplementation(
      () =>
        new Promise<IpcResult<CleanupPlan>>((resolve) => {
          release = resolve;
        }),
    );
    useUiStore.getState().openSheet({ source: 'queue', planId });
    render(ui(<ConfirmSheetHost />));

    expect(screen.getByRole('status')).toHaveTextContent('Loading the items…');
    expect(header()).toBe('Loading plan…');
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus();
    expect(deleteButton()).toBeDisabled();

    await act(async () => {
      release({ ok: true, value: plan });
      await Promise.resolve();
    });
    expect(await screen.findByText(plan.items[0]!.label)).toBeInTheDocument();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('wraps Tab from the last control to the first, and Shift+Tab back', async () => {
    const user = userEvent.setup();
    await openSheet([MERGED_A, MERGED_B], { source: 'chat' });

    const region = screen.getByRole('region', { name: 'Items to delete' });
    const last = deleteButton();
    expect(last).toBeEnabled();
    last.focus();
    await user.tab();
    expect(region).toHaveFocus();

    await user.tab({ shift: true });
    expect(last).toHaveFocus();
    await user.tab({ shift: true });
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus();
  });

  it('keeps Tab inside the dialog even when focus is outside it', async () => {
    const user = userEvent.setup();
    render(<button type="button">outside</button>);
    await openSheet([MERGED_A]);
    const outside = screen.getByRole('button', { name: 'outside' });
    outside.focus();
    await user.tab();
    expect(dialog().contains(document.activeElement)).toBe(true);
  });

  it('closes on Esc and returns focus to the opener', async () => {
    const user = userEvent.setup();
    render(<button type="button">Open sheet</button>);
    const opener = screen.getByRole('button', { name: 'Open sheet' });
    opener.focus();
    await openSheet([MERGED_A]);
    expect(opener).not.toHaveFocus();

    await user.keyboard('{Escape}');
    expect(useUiStore.getState().sheet).toBeNull();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(opener).toHaveFocus();
  });

  it('closes on Cancel', async () => {
    const user = userEvent.setup();
    await openSheet([MERGED_A]);
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(useUiStore.getState().sheet).toBeNull();
  });

  it("falls back to the queue's Review button when the opener is gone", async () => {
    const user = userEvent.setup();
    const { unmount } = render(<button type="button">Gone soon</button>);
    screen.getByRole('button', { name: 'Gone soon' }).focus();
    await openSheet([MERGED_A]);
    unmount();
    render(
      <>
        <h1 id="screen-title">Cleanup queue</h1>
        <button type="button" data-return-focus="review">
          Review and delete
        </button>
      </>,
    );

    await user.keyboard('{Escape}');
    expect(screen.getByRole('button', { name: 'Review and delete' })).toHaveFocus();
  });

  it('falls back to the main heading when neither opener nor Review button exist', async () => {
    const user = userEvent.setup();
    const { unmount } = render(<button type="button">Gone soon</button>);
    screen.getByRole('button', { name: 'Gone soon' }).focus();
    await openSheet([MERGED_A]);
    unmount();
    render(<h1 id="screen-title">Worktrees</h1>);

    await user.keyboard('{Escape}');
    expect(screen.getByRole('heading', { level: 1, name: 'Worktrees' })).toHaveFocus();
  });

  it('ignores Esc while executing', async () => {
    const user = userEvent.setup();
    await openSheet([MERGED_A]);
    act(() => {
      useUiStore.getState().setSheetPhase('executing');
    });
    await user.keyboard('{Escape}');
    expect(useUiStore.getState().sheet).not.toBeNull();
    expect(dialog()).toBeInTheDocument();
    // The Executing state owns the dialog now; its Cancel stops the run, it does not close.
    expect(screen.getByRole('heading', { level: 2 })).toHaveTextContent(/^Deleting 1 item…$/);
  });
});

describe('ConfirmSheet contents', () => {
  it('shows the exact header, the live total and the plan expiry countdown', async () => {
    const { plan } = await openSheet([MERGED_A, MERGED_B]);
    const total = plan.items.reduce((sum, item) => sum + (item.sizeBytes ?? 0), 0);
    expect(header()).toBe(`Delete 2 items · up to ${formatBytes(total)}. This can't be undone.`);
    expect(deleteButton()).toHaveTextContent('Delete 2 items');
    expect(deleteButton()).not.toHaveTextContent(/free/i);
    expect(
      within(dialog()).getByText(`Total · ${formatBytes(total, { upTo: true })}`),
    ).toBeVisible();
    expect(within(dialog()).getByText(/^Plan expires in \d+:\d\d$/)).toBeVisible();
  });

  it('shows the Planned-by-Claude line and Back to chat only for chat plans', async () => {
    const user = userEvent.setup();
    await openSheet([MERGED_A], { source: 'chat' });
    expect(screen.getByText(CHAT_SOURCE_LINE)).toBeVisible();
    expect(CHAT_SOURCE_LINE).toBe(
      'Planned by Claude from your chat. Nothing runs until you confirm.',
    );
    await user.click(screen.getByRole('button', { name: 'Back to chat' }));
    expect(useUiStore.getState().sheet).toBeNull();
  });

  it('has neither for a queue plan', async () => {
    await openSheet([MERGED_A], { source: 'queue' });
    expect(screen.queryByText(CHAT_SOURCE_LINE)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Back to chat' })).not.toBeInTheDocument();
  });

  it('repeats the delete disclaimer as a warning in the action bar with the Delete button', async () => {
    await openSheet([MERGED_A]);
    const actions = deleteButton().closest('footer')!;
    expect(within(actions).getByText(DELETE_DISCLAIMER)).toBeVisible();
    // Screen readers hear it when they reach the button that deletes.
    expect(deleteButton()).toHaveAccessibleDescription(DELETE_DISCLAIMER);
  });

  it('shows the disclaimer on a chat plan too', async () => {
    await openSheet([MERGED_A], { source: 'chat' });
    expect(screen.getByText(DELETE_DISCLAIMER)).toBeVisible();
  });

  it('shows the disclaimer while the plan is still loading', async () => {
    const planId = await createPlan([MERGED_A]);
    vi.spyOn(client, 'planGet').mockImplementation(
      () => new Promise<IpcResult<CleanupPlan>>(() => undefined),
    );
    useUiStore.getState().openSheet({ source: 'queue', planId });
    render(ui(<ConfirmSheetHost />));
    expect(header()).toBe('Loading plan…');
    expect(screen.getByText(DELETE_DISCLAIMER)).toBeVisible();
  });

  it('renders the reassurance from the included items', async () => {
    await openSheet([MERGED_A, MERGED_B]);
    expect(screen.getByText('All 2 branches are merged and clean.')).toBeVisible();
  });

  it('shows argv with display quoting, never built on the client', async () => {
    const { plan } = await openSheet([SPACED, MERGED_A]);
    const spaced = plan.items.find((item) => item.itemId === SPACED)!;
    const line = displayArgv(spaced.argv[0]!);
    expect(line).toContain("'");
    expect(line).toContain("'/Users/mike/Documents/_dev/jema-move/.claude/worktrees/city fresno'");
    const list = screen.getByRole('list', { name: `Commands for ${spaced.label}` });
    expect(within(list).getByText(line)).toBeVisible();

    const plain = plan.items.find((item) => item.itemId === MERGED_A)!;
    const plainList = screen.getByRole('list', { name: `Commands for ${plain.label}` });
    expect(within(plainList).getByText(displayArgv(plain.argv[0]!))).toBeVisible();
  });

  it('shows one line per command for remove_with_branch', async () => {
    const { plan } = await openSheet([MERGED_A], { action: 'remove_with_branch' });
    const item = plan.items[0]!;
    expect(item.argv).toHaveLength(2);
    const list = screen.getByRole('list', { name: `Commands for ${item.label}` });
    expect(
      within(list)
        .getAllByRole('listitem')
        .map((li) => li.textContent),
    ).toEqual(item.argv.map((argv) => displayArgv(argv)));
  });

  it('lists the deletePaths of a clear_build_dirs item', async () => {
    const { plan } = await openSheet([MERGED_A], { action: 'clear_build_dirs' });
    const item = plan.items[0]!;
    expect(item.deletePaths?.length).toBeGreaterThan(0);
    const list = screen.getByRole('list', { name: `Folders deleted for ${item.label}` });
    for (const path of item.deletePaths ?? []) {
      expect(within(list).getByText(path)).toBeVisible();
    }
  });

  it("labels a Docker action's size as up to X, reclaimable now", async () => {
    const { plan } = await openSheet([BUILD_CACHE]);
    const item = plan.items[0]!;
    const row = screen.getByText(item.label).closest('li')!;
    expect(
      within(row).getByText(formatBytes(item.reclaimableBytes!, { upTo: true })),
    ).toBeVisible();
    expect(within(row).getByText('reclaimable now')).toBeVisible();
  });

  it('shows a blocked item as excluded with its reason, outside the total', async () => {
    const { plan } = await openSheet([MERGED_A, IN_USE_IMAGE]);
    const blocked = plan.items.find((item) => item.itemId === IN_USE_IMAGE)!;
    const row = screen.getByText(blocked.label).closest('li')!;
    expect(within(row).getByText('Excluded')).toBeVisible();
    expect(row).toHaveTextContent('Something is using it right now.');
    expect(within(row).queryByRole('checkbox')).not.toBeInTheDocument();
    expect(header()).toMatch(/^Delete 1 item · /);
  });
});

describe('ConfirmSheet overrides', () => {
  it('leaves an unchecked override item out until it is checked', async () => {
    const user = userEvent.setup();
    const { plan } = await openSheet([MERGED_A, DIRTY]);
    const dirty = plan.items.find((item) => item.itemId === DIRTY)!;
    const merged = plan.items.find((item) => item.itemId === MERGED_A)!;
    const label = dirty.requiredControls.find((control) => control.kind === 'override')!.label;

    const checkbox = screen.getByRole('checkbox', { name: label });
    expect(checkbox).not.toBeChecked();
    expect(header()).toBe(
      `Delete 1 item · up to ${formatBytes(merged.sizeBytes!)}. This can't be undone.`,
    );
    expect(screen.getByText('The branch is merged and clean.')).toBeVisible();

    await user.click(checkbox);
    expect(checkbox).toBeChecked();
    expect(header()).toBe(
      `Delete 2 items · up to ${formatBytes(merged.sizeBytes! + dirty.sizeBytes!)}. This can't be undone.`,
    );
    expect(screen.queryByText('The branch is merged and clean.')).not.toBeInTheDocument();
    expect(screen.getByText('1 of 2 branches are merged and clean.')).toBeVisible();
    expect(screen.getByText(/^1 worktree needs your override/)).toBeVisible();

    await user.click(checkbox);
    expect(header()).toMatch(/^Delete 1 item · /);
  });

  it('sends only the checked overrides to plan:confirm', async () => {
    const user = userEvent.setup();
    const planConfirm = vi.spyOn(client, 'planConfirm');
    const { planId, plan } = await openSheet([MERGED_A, DIRTY]);

    await user.click(deleteButton());
    expect(planConfirm).toHaveBeenLastCalledWith({
      planId,
      planHash: plan.planHash,
      overrides: [],
      typedConfirms: {},
    });
  });

  it('sends a checked override', async () => {
    const user = userEvent.setup();
    const planConfirm = vi.spyOn(client, 'planConfirm');
    const { plan } = await openSheet([MERGED_A, DIRTY]);
    const label = plan.items
      .find((item) => item.itemId === DIRTY)!
      .requiredControls.find((control) => control.kind === 'override')!.label;

    await user.click(screen.getByRole('checkbox', { name: label }));
    await user.click(deleteButton());
    expect(planConfirm).toHaveBeenCalledTimes(1);
    expect(planConfirm.mock.calls[0]![0].overrides).toEqual([DIRTY]);
  });
});

describe('ConfirmSheet typed confirmation', () => {
  it('walks empty, mismatch and match states', async () => {
    const user = userEvent.setup();
    const planConfirm = vi.spyOn(client, 'planConfirm');
    const { planId, plan } = await openSheet([MERGED_A, DB_VOLUME]);
    const volume = plan.items.find((item) => item.itemId === DB_VOLUME)!;
    const label = volume.requiredControls.find(
      (control) => control.kind === 'typed_confirm',
    )!.label;
    const input = screen.getByLabelText(label);
    const merged = plan.items.find((item) => item.itemId === MERGED_A)!;

    // Empty: the volume is out of the total and confirm is disabled even with another item in.
    expect(input).toHaveValue('');
    expect(input).toHaveAttribute('aria-invalid', 'false');
    expect(deleteButton()).toBeDisabled();
    expect(header()).toBe(
      `Delete 1 item · up to ${formatBytes(merged.sizeBytes!)}. This can't be undone.`,
    );

    // Wrong case and an untrimmed trailing space both mismatch.
    for (const wrong of ['Foundana_pgdata', `${DB_NAME} `]) {
      await user.clear(input);
      await user.type(input, wrong);
      expect(input).toHaveValue(wrong);
      expect(input).toBeInvalid();
      expect(input).toHaveAttribute('aria-invalid', 'true');
      const describedBy = input.getAttribute('aria-describedby');
      expect(describedBy).toBeTruthy();
      expect(document.getElementById(describedBy!)).toHaveTextContent(/does not match/);
      expect(deleteButton()).toBeDisabled();
      expect(header()).toMatch(/^Delete 1 item · /);
    }

    // Exact match includes it; pasting works.
    await user.clear(input);
    await user.click(input);
    await user.paste(DB_NAME);
    expect(input).toHaveAttribute('aria-invalid', 'false');
    expect(deleteButton()).toBeEnabled();
    expect(header()).toMatch(/^Delete 2 items · /);

    await user.click(deleteButton());
    expect(planConfirm).toHaveBeenCalledWith({
      planId,
      planHash: plan.planHash,
      overrides: [],
      typedConfirms: { [DB_VOLUME]: DB_NAME },
    });
  });
});

describe('ConfirmSheet errors and re-plan', () => {
  const MAPPED: ErrorCode[] = [
    'PLAN_EXPIRED',
    'PLAN_STALE',
    'PLAN_HASH_MISMATCH',
    'BUSY',
    'TOKEN_INVALID',
    'TYPED_CONFIRM_MISMATCH',
  ];

  it.each(MAPPED)('maps %s to an inline alert with a Re-plan action', async (code) => {
    const user = userEvent.setup();
    vi.spyOn(client, 'planConfirm').mockResolvedValue({
      ok: false,
      error: { code, message: 'raw main message' },
    });
    await openSheet([MERGED_A]);
    await user.click(deleteButton());

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(planErrorView({ code, message: '' }).text);
    expect(alert).not.toHaveTextContent('raw main message');
    expect(within(alert).getByRole('button', { name: 'Re-plan' })).toBeVisible();
    // The button is usable again after a failure.
    expect(deleteButton()).toBeEnabled();
    expect(deleteButton()).toHaveAttribute('aria-busy', 'false');
  });

  it('maps a failure of cleanup:execute the same way', async () => {
    const user = userEvent.setup();
    vi.spyOn(client, 'cleanupExecute').mockResolvedValue({
      ok: false,
      error: { code: 'BUSY', message: 'A cleanup is already running.', retryable: true },
    });
    await openSheet([MERGED_A]);
    await user.click(deleteButton());
    expect(await screen.findByRole('alert')).toHaveTextContent(
      planErrorView({ code: 'BUSY', message: '' }).text,
    );
    expect(useUiStore.getState().sheet?.phase).toBe('review');
  });

  it('shows an unmapped failure as an alert without Re-plan', async () => {
    const user = userEvent.setup();
    vi.spyOn(client, 'planConfirm').mockResolvedValue({
      ok: false,
      error: { code: 'VALIDATION_FAILED', message: 'The request arguments are invalid.' },
    });
    await openSheet([MERGED_A]);
    await user.click(deleteButton());
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('The request arguments are invalid.');
    expect(within(alert).queryByRole('button', { name: 'Re-plan' })).not.toBeInTheDocument();
  });

  it('Re-plan asks for the same ids and resets overrides and typed confirms', async () => {
    const user = userEvent.setup();
    const planCreate = vi.spyOn(client, 'planCreate');
    const { planId, plan } = await openSheet([MERGED_A, DIRTY, DB_VOLUME]);
    const overrideLabel = plan.items
      .find((item) => item.itemId === DIRTY)!
      .requiredControls.find((control) => control.kind === 'override')!.label;
    const typedLabel = plan.items
      .find((item) => item.itemId === DB_VOLUME)!
      .requiredControls.find((control) => control.kind === 'typed_confirm')!.label;

    await user.click(screen.getByRole('checkbox', { name: overrideLabel }));
    await user.type(screen.getByLabelText(typedLabel), DB_NAME);
    expect(deleteButton()).toBeEnabled();

    vi.spyOn(client, 'planConfirm').mockResolvedValueOnce({
      ok: false,
      error: { code: 'PLAN_HASH_MISMATCH', message: 'x' },
    });
    await user.click(deleteButton());
    await user.click(await screen.findByRole('button', { name: 'Re-plan' }));

    await waitFor(() => {
      expect(useUiStore.getState().sheet?.planId).not.toBe(planId);
    });
    expect(planCreate).toHaveBeenCalledTimes(2);
    expect(planCreate).toHaveBeenLastCalledWith({
      itemIds: plan.items.map((item) => item.itemId),
      action: 'remove',
    });
    // A fresh session: nothing carried over, no alert, dialog still the same element.
    const freshCheckbox = await screen.findByRole('checkbox', { name: overrideLabel });
    expect(freshCheckbox).not.toBeChecked();
    expect(screen.getByLabelText(typedLabel)).toHaveValue('');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(deleteButton()).toBeDisabled();
  });

  it('shows the stale banner and disables confirm', async () => {
    await openSheet([MERGED_A]);
    expect(deleteButton()).toBeEnabled();
    act(() => {
      useUiStore.setState((state) => ({ sheet: state.sheet && { ...state.sheet, stale: true } }));
    });
    expect(STALE_PLAN_TEXT).toBe('Plan is out of date — re-plan');
    expect(screen.getByText(STALE_PLAN_TEXT)).toBeVisible();
    expect(deleteButton()).toBeDisabled();
  });

  it('treats a plan past its expiry as expired', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await openSheet([MERGED_A]);
    expect(deleteButton()).toBeEnabled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(16 * 60_000);
    });
    expect(screen.getByRole('alert')).toHaveTextContent(
      planErrorView({ code: 'PLAN_EXPIRED', message: '' }).text,
    );
    expect(screen.getByText('Plan expired')).toBeVisible();
    expect(deleteButton()).toBeDisabled();
  });

  it('shows a plan that failed to load as an alert, and re-plans from the queue', async () => {
    const user = userEvent.setup();
    const planId = await createPlan([MERGED_A]);
    useUiStore
      .getState()
      .addToQueue([{ itemId: MERGED_A, label: 'a', sizeBytes: 1, override: false }]);
    vi.spyOn(client, 'planGet').mockResolvedValueOnce({
      ok: false,
      error: { code: 'PLAN_EXPIRED', message: 'x' },
    });
    useUiStore.getState().openSheet({ source: 'queue', planId });
    render(ui(<ConfirmSheetHost />));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(planErrorView({ code: 'PLAN_EXPIRED', message: '' }).text);
    expect(header()).toBe('This plan is unavailable');
    expect(deleteButton()).toBeDisabled();

    const planCreate = vi.spyOn(client, 'planCreate');
    await user.click(within(alert).getByRole('button', { name: 'Re-plan' }));
    expect(planCreate).toHaveBeenCalledWith({ itemIds: [MERGED_A], action: 'remove' });
    await waitFor(() => {
      expect(useUiStore.getState().sheet?.planId).not.toBe(planId);
    });
    expect(await screen.findByText(/^Delete 1 item · /)).toBeVisible();
  });
});

describe('ConfirmSheet confirming', () => {
  it('goes busy at once and sends a single request on a double click', async () => {
    const user = userEvent.setup();
    let release: (value: IpcResult<{ confirmationToken: string }>) => void = () => undefined;
    const planConfirm = vi.spyOn(client, 'planConfirm').mockImplementation(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    const cleanupExecute = vi.spyOn(client, 'cleanupExecute');
    await openSheet([MERGED_A, MERGED_B]);

    await user.dblClick(deleteButton());
    const busy = screen.getByRole('button', { name: 'Deleting…' });
    expect(busy).toHaveAttribute('aria-busy', 'true');
    expect(planConfirm).toHaveBeenCalledTimes(1);
    expect(cleanupExecute).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();

    await act(async () => {
      release({ ok: true, value: { confirmationToken: 'token-x' } });
      await Promise.resolve();
    });
  });

  it('runs plan:confirm then cleanup:execute, then hands over to the executing phase', async () => {
    const user = userEvent.setup();
    const planConfirm = vi.spyOn(client, 'planConfirm');
    const cleanupExecute = vi.spyOn(client, 'cleanupExecute');
    const { planId } = await openSheet([MERGED_A]);

    await user.click(deleteButton());
    await waitFor(() => {
      expect(useUiStore.getState().sheet?.phase).toBe('executing');
    });
    expect(planConfirm).toHaveBeenCalledTimes(1);
    expect(cleanupExecute).toHaveBeenCalledTimes(1);
    expect(cleanupExecute.mock.calls[0]![0].planId).toBe(planId);
    const confirmed = await planConfirm.mock.results[0]!.value;
    expect(cleanupExecute.mock.calls[0]![0].confirmationToken).toBe(
      (confirmed as { value: { confirmationToken: string } }).value.confirmationToken,
    );
    // The Executing state (and then the Result) takes over the dialog from the review controls.
    expect(
      await screen.findByRole('heading', { level: 2, name: 'Cleanup finished' }),
    ).toBeVisible();
  });
});
