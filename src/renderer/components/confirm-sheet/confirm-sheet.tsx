import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import type { AppError, CleanupPlan, ItemId, PlanItem } from '@shared/contracts';
import { DELETE_DISCLAIMER } from '@shared/contracts';
import { formatBytes } from '@lib/format/format';
import { buildReassurance } from '@lib/safety/display';
import { useClient } from '../../ipc/client';
import { useUiStore, type SheetState } from '../../state/ui-store';
import { StatusMessage } from '../status-message';
import styles from './confirm-sheet.module.css';
import { planErrorView, planExpiredError } from './plan-errors';
import { recallPlan, rememberPlan } from './plan-registry';
import {
  confirmSelections,
  EMPTY_CONTROLS,
  formatCountdown,
  hasUnmetTypedConfirm,
  includedItems,
  isIncluded,
  plural,
  totalBytes,
  type ReviewControls,
} from './review-model';
import { SheetItemRow } from './sheet-item-row';
import { resultSummary, retryableIds, SheetRunView, type RunRow } from './sheet-run-view';
import { useCleanupRun } from './use-cleanup-run';
import { useDialogFocus } from './use-dialog-focus';

export const CHAT_SOURCE_LINE = 'Planned by Claude from your chat. Nothing runs until you confirm.';
export const STALE_PLAN_TEXT = 'Plan is out of date — re-plan';
const CLOCK_TICK_MS = 1000;
const LOAD_FAILED: AppError = { code: 'INTERNAL', message: 'The plan could not be loaded.' };
const REQUEST_FAILED: AppError = { code: 'INTERNAL', message: 'The request did not complete.' };

type Load =
  | { status: 'loading' }
  | { status: 'ready'; plan: CleanupPlan }
  | { status: 'failed'; error: AppError };

/** Everything the user did to one plan. A different planId starts from scratch. */
interface Session {
  planId: string;
  load: Load;
  controls: ReviewControls;
  /** Failure from plan:confirm, cleanup:execute or plan:create, shown inline. */
  error: AppError | null;
  /** A confirmation is in flight (or handed to the executing phase). */
  busy: boolean;
  /** A Re-plan request is in flight. */
  replanning: boolean;
}

function freshSession(planId: string): Session {
  return {
    planId,
    load: { status: 'loading' },
    controls: EMPTY_CONTROLS,
    error: null,
    busy: false,
    replanning: false,
  };
}

/** Wall clock that re-renders once a second while `active`. */
function useClock(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return undefined;
    setNow(Date.now());
    const timer = setInterval(() => {
      setNow(Date.now());
    }, CLOCK_TICK_MS);
    return () => {
      clearInterval(timer);
    };
  }, [active]);
  return now;
}

interface Group {
  key: 'worktrees' | 'docker';
  title: string;
  items: PlanItem[];
}

function groupItems(items: readonly PlanItem[]): Group[] {
  const worktrees = items.filter((item) => item.kind === 'worktree');
  const docker = items.filter((item) => item.kind !== 'worktree');
  const groups: Group[] = [];
  if (worktrees.length > 0) groups.push({ key: 'worktrees', title: 'Worktrees', items: worktrees });
  if (docker.length > 0) groups.push({ key: 'docker', title: 'Docker', items: docker });
  return groups;
}

function SkeletonRows(): ReactNode {
  return (
    <div className={styles.skeleton} role="status" aria-live="polite">
      <span className={styles.srOnly}>Loading the items…</span>
      {[0, 1, 2].map((row) => (
        <div key={row} className={styles.skeletonRow} aria-hidden="true">
          <span className={styles.skeletonLine} />
          <span className={styles.skeletonLineShort} />
        </div>
      ))}
    </div>
  );
}

export interface ConfirmSheetProps {
  sheet: SheetState;
}

/**
 * The confirmation sheet: a modal that shows main's stored plan exactly as it will run, lets the
 * user include risky items, and confirms. Once cleanup:execute has started a run the same dialog
 * shows the Executing state and then the Result, driven by `sheet.phase` and `useCleanupRun`.
 */
export function ConfirmSheet({ sheet }: ConfirmSheetProps): ReactNode {
  const client = useClient();
  const closeSheet = useUiStore((state) => state.closeSheet);
  const openSheet = useUiStore((state) => state.openSheet);
  const setSheetPhase = useUiStore((state) => state.setSheetPhase);
  const applyCleanupResult = useUiStore((state) => state.applyCleanupResult);
  const queue = useUiStore((state) => state.cleanupQueue);
  const { planId, source } = sheet;

  const dialogRef = useRef<HTMLDialogElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const disclaimerId = useId();
  const inFlight = useRef(false);
  const appliedRunId = useRef<string | null>(null);
  // Set by Retry failed: the review it opens puts focus on Cancel.
  const focusCancelOnReview = useRef(false);

  const [stored, setStored] = useState<Session>(() => freshSession(planId));
  const session = stored.planId === planId ? stored : freshSession(planId);
  const update = useCallback(
    (patch: Partial<Omit<Session, 'planId'>> | ((current: Session) => Partial<Session>)) => {
      setStored((previous) => {
        const base = previous.planId === planId ? previous : freshSession(planId);
        return { ...base, ...(typeof patch === 'function' ? patch(base) : patch) };
      });
    },
    [planId],
  );

  useEffect(() => {
    let active = true;
    client
      .planGet(planId)
      .then((result) => {
        if (!active) return;
        update({
          load: result.ok
            ? { status: 'ready', plan: result.value }
            : { status: 'failed', error: result.error },
        });
      })
      .catch(() => {
        if (active) update({ load: { status: 'failed', error: LOAD_FAILED } });
      });
    return () => {
      active = false;
    };
  }, [client, planId, update]);

  const plan = session.load.status === 'ready' ? session.load.plan : null;
  const { controls, busy, replanning } = session;
  const locked = busy || replanning || sheet.phase !== 'review';
  // Mid-run the sheet cannot be dismissed; once the result is showing it can.
  const canClose = sheet.phase === 'result' || !locked;

  // Mounting past Review means a renderer reload mid-run: follow the run main still has.
  const [reattach] = useState(sheet.phase !== 'review');
  const run = useCleanupRun({ client, reattach });
  const { attach: attachRun, reset: resetRun } = run;

  const { onKeyDown, onCancel } = useDialogFocus({
    dialogRef,
    initialFocusRef: cancelRef,
    canClose,
    onClose: closeSheet,
  });

  const clock = useClock(plan !== null);
  const expired = plan !== null && clock >= plan.expiresAt;
  const stale = sheet.stale || plan?.stale === true;

  const items = useMemo(() => plan?.items ?? [], [plan]);
  const included = useMemo(() => includedItems(items, controls), [items, controls]);
  const total = totalBytes(included);
  const reassurance = useMemo(() => buildReassurance(included), [included]);
  const typedUnmet = hasUnmetTypedConfirm(items, controls);

  // What this plan was made with: decides what a partial result means and what Retry/Re-plan ask for.
  const request = recallPlan(planId);
  const action = request?.action ?? 'remove';

  const runRows = useMemo<RunRow[]>(() => {
    if (run.lost && !run.result) return [];
    const labels = new Map(items.map((item) => [item.itemId, item.label]));
    const views = new Map(run.items.map((view) => [view.itemId, view]));
    const order = items.length > 0 ? items.map((item) => item.itemId) : [...views.keys()];
    return order.map((itemId) => ({
      itemId,
      label: labels.get(itemId) ?? itemId,
      view: views.get(itemId) ?? { itemId, state: 'pending' },
    }));
  }, [items, run.items, run.lost, run.result]);

  // The result ends the run: drop what was removed from the queue and selection (silently), then
  // show it. Failed and skipped items stay where they were, flagged by their result rows.
  const { phase } = sheet;
  const { result: runResult, lost: runLost } = run;
  useEffect(() => {
    if (phase !== 'executing') return;
    if (runResult) {
      if (appliedRunId.current !== runResult.runId) {
        appliedRunId.current = runResult.runId;
        applyCleanupResult(runResult.results, action);
      }
    } else if (!runLost) {
      return;
    }
    // The run has left Executing: release the confirm guard and busy state so a later confirm in
    // this sheet instance (back at Review) is not silently ignored.
    inFlight.current = false;
    update({ busy: false });
    setSheetPhase('result');
  }, [phase, runResult, runLost, action, applyCleanupResult, setSheetPhase, update]);

  // A retry opens a new plan's Review: land on Cancel, like a freshly opened sheet.
  useEffect(() => {
    if (phase === 'review' && focusCancelOnReview.current) {
      focusCancelOnReview.current = false;
      cancelRef.current?.focus();
    }
  }, [planId, phase]);

  const rescan = (): void => {
    void client.scanStart({ force: true });
    closeSheet();
  };

  const shownError: AppError | null =
    session.error ??
    (session.load.status === 'failed' ? session.load.error : null) ??
    (expired ? planExpiredError() : null);
  const errorView = shownError ? planErrorView(shownError) : null;

  const canConfirm =
    plan !== null &&
    !replanning &&
    included.length > 0 &&
    !typedUnmet &&
    !stale &&
    !expired &&
    sheet.phase === 'review';

  const setOverride = (itemId: ItemId, checked: boolean): void => {
    update((current) => {
      const overrides = new Set(current.controls.overrides);
      if (checked) overrides.add(itemId);
      else overrides.delete(itemId);
      return { controls: { ...current.controls, overrides } };
    });
  };

  const setTyped = (itemId: ItemId, value: string): void => {
    update((current) => ({
      controls: { ...current.controls, typed: { ...current.controls.typed, [itemId]: value } },
    }));
  };

  const fail = (error: AppError): void => {
    inFlight.current = false;
    update({ busy: false, replanning: false, error });
  };

  const confirm = async (): Promise<void> => {
    // The ref closes the gap before the busy state re-renders, so a double click sends one request.
    if (inFlight.current || !plan || !canConfirm) return;
    inFlight.current = true;
    update({ busy: true, error: null });
    try {
      const confirmed = await client.planConfirm({
        planId: plan.planId,
        planHash: plan.planHash,
        ...confirmSelections(plan.items, controls),
      });
      if (!confirmed.ok) {
        fail(confirmed.error);
        return;
      }
      const started = await client.cleanupExecute({
        planId: plan.planId,
        confirmationToken: confirmed.value.confirmationToken,
      });
      if (!started.ok) {
        fail(started.error);
        return;
      }
      // The run is under way: follow it by id (events buffered before this point are applied) and
      // hand the sheet to the Executing state. The sheet stays busy until it closes.
      attachRun(started.value.runId);
      setSheetPhase('executing');
    } catch {
      fail(REQUEST_FAILED);
    }
  };

  // What Re-plan asks for again: the ids and action this plan was made with.
  const replanIds: readonly ItemId[] | null = plan
    ? plan.items.map((item) => item.itemId)
    : (request?.itemIds ?? (source === 'queue' && queue.size > 0 ? [...queue.keys()] : null));

  const replan = async (): Promise<void> => {
    if (!replanIds || inFlight.current) return;
    inFlight.current = true;
    update({ replanning: true, error: null });
    try {
      const created = await client.planCreate({ itemIds: [...replanIds], action });
      if (!created.ok) {
        fail(created.error);
        return;
      }
      inFlight.current = false;
      rememberPlan(created.value.planId, { itemIds: replanIds, action });
      // A new planId starts a fresh session: overrides, typed confirms and errors are reset.
      openSheet({ source, planId: created.value.planId });
    } catch {
      fail(REQUEST_FAILED);
    }
  };

  // Retry failed: a new plan for the failed and partly removed items only, with the same action.
  // Skipped items are left out; skipped_changed ones need a fresh plan from the queue.
  const retryIds = retryableIds(runRows, action);
  const retry = async (): Promise<void> => {
    if (retryIds.length === 0 || session.replanning) return;
    update({ replanning: true, error: null });
    try {
      const created = await client.planCreate({ itemIds: [...retryIds], action });
      if (!created.ok) {
        fail(created.error);
        return;
      }
      rememberPlan(created.value.planId, { itemIds: retryIds, action });
      // The old run's confirmation is spent: stop following it, and let the new plan be confirmed
      // (and its token obtained) from scratch. A new planId resets overrides and typed confirms.
      inFlight.current = false;
      focusCancelOnReview.current = true;
      resetRun();
      openSheet({ source, planId: created.value.planId });
    } catch {
      fail(REQUEST_FAILED);
    }
  };

  const replanButton = replanIds
    ? {
        label: 'Re-plan',
        primary: true,
        onClick: () => {
          void replan();
        },
      }
    : undefined;

  const heading =
    plan !== null
      ? `Delete ${plural(included.length, 'item', 'items')} · ${formatBytes(total, { upTo: true })}. This can't be undone.`
      : session.load.status === 'failed'
        ? 'This plan is unavailable'
        : 'Loading plan…';

  const countdown = plan !== null && !expired ? formatCountdown(plan.expiresAt - clock) : null;

  // Mounted from the first render so that text appearing in it is announced.
  const announcement =
    sheet.phase === 'executing'
      ? run.cancelling
        ? 'Cancelling. The run stops after the current item.'
        : runRows.length > 0
          ? `Deleting ${plural(runRows.length, 'item', 'items')}.`
          : 'Deleting.'
      : sheet.phase === 'result'
        ? runResult
          ? resultSummary(runRows)
          : 'The cleanup is no longer running.'
        : '';

  return (
    <dialog
      ref={dialogRef}
      className={styles.sheet}
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      aria-busy={plan === null && session.load.status === 'loading'}
      onKeyDown={onKeyDown}
      onCancel={onCancel}
      onClose={() => {
        // A close the app did not ask for (a forced close event) must not end a run's view.
        const element = dialogRef.current;
        if (!canClose && element?.isConnected && !element.open) element.showModal();
      }}
    >
      <div
        className={styles.srOnly}
        aria-live="polite"
        aria-atomic="true"
        data-testid="sheet-announcer"
      >
        {announcement}
      </div>

      {sheet.phase !== 'review' ? (
        <SheetRunView
          phase={sheet.phase}
          titleId={titleId}
          rows={runRows}
          action={action}
          result={runResult}
          cancelling={run.cancelling}
          lost={runLost}
          onCancel={run.cancel}
          onClose={closeSheet}
          onRescan={rescan}
          onRetry={() => {
            void retry();
          }}
          retrying={replanning}
          retryError={session.error ? planErrorView(session.error).text : null}
        />
      ) : (
        <>
          <header className={styles.header}>
            {source === 'chat' ? <p className={styles.source}>{CHAT_SOURCE_LINE}</p> : null}
            <h2 id={titleId} className={styles.title}>
              {heading}
            </h2>
          </header>

          <div className={styles.body} role="region" aria-label="Items to delete" tabIndex={0}>
            {errorView ? (
              <StatusMessage
                variant="error"
                title={errorView.text}
                action={errorView.replan ? replanButton : undefined}
              />
            ) : null}
            {stale ? (
              <StatusMessage
                variant="banner"
                tone="warn"
                title={STALE_PLAN_TEXT}
                action={errorView?.replan ? undefined : replanButton}
              />
            ) : null}

            {session.load.status === 'loading' ? <SkeletonRows /> : null}

            {plan !== null
              ? groupItems(plan.items).map((group) => (
                  <section key={group.key} className={styles.group} aria-label={group.title}>
                    <h3 className={styles.groupTitle}>
                      {group.title} ·{' '}
                      {formatBytes(
                        totalBytes(group.items.filter((item) => isIncluded(item, controls))),
                        {
                          upTo: true,
                        },
                      )}
                    </h3>
                    <ul className={styles.itemList}>
                      {group.items.map((item) => (
                        <SheetItemRow
                          key={item.itemId}
                          item={item}
                          included={isIncluded(item, controls)}
                          overridden={controls.overrides.has(item.itemId)}
                          typed={controls.typed[item.itemId] ?? ''}
                          disabled={locked}
                          onOverride={(checked) => {
                            setOverride(item.itemId, checked);
                          }}
                          onTyped={(value) => {
                            setTyped(item.itemId, value);
                          }}
                        />
                      ))}
                    </ul>
                  </section>
                ))
              : null}

            {reassurance.length > 0 ? (
              <div className={styles.reassurance}>
                {reassurance.map((sentence) => (
                  <p key={sentence}>{sentence}</p>
                ))}
              </div>
            ) : null}
          </div>

          <footer className={styles.actions}>
            <p id={disclaimerId} className={styles.disclaimer}>
              {DELETE_DISCLAIMER}
            </p>
            {source === 'chat' ? (
              <button
                type="button"
                className={styles.secondary}
                disabled={locked}
                onClick={closeSheet}
              >
                Back to chat
              </button>
            ) : null}
            <div className={styles.summary}>
              {plan !== null ? (
                <>
                  <span className={styles.summaryTotal}>
                    Total · {formatBytes(total, { upTo: true })}
                  </span>
                  <span className={styles.summaryExpiry}>
                    {countdown ? `Plan expires in ${countdown}` : 'Plan expired'}
                  </span>
                </>
              ) : null}
            </div>
            <button
              ref={cancelRef}
              type="button"
              className={styles.secondary}
              disabled={locked}
              onClick={closeSheet}
            >
              Cancel
            </button>
            <button
              type="button"
              className={styles.danger}
              disabled={!busy && !canConfirm}
              aria-busy={busy}
              aria-describedby={disclaimerId}
              onClick={() => void confirm()}
            >
              {busy ? 'Deleting…' : `Delete ${plural(included.length, 'item', 'items')}`}
            </button>
          </footer>
        </>
      )}
    </dialog>
  );
}
