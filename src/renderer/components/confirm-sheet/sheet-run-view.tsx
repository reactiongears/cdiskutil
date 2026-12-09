import { useEffect, useRef, type ReactNode } from 'react';
import {
  parseItemId,
  type CleanupAction,
  type CleanupRunResult,
  type ExecReason,
  type ItemId,
} from '@shared/contracts';
import { formatBytes } from '@lib/format/format';
import { partialMeansGone } from '../../state/cleanup-outcome';
import { cx } from '../cx';
import { plural } from './review-model';
import type { ItemRunState, RunItemView } from './use-cleanup-run';
import styles from './confirm-sheet.module.css';

export const DOCKER_VM_NOTE = 'macOS gets the space back after Docker Desktop compacts its disk.';
export const CANCELLING_LABEL = 'Cancelling…';
const PARTIAL_WORKTREE = 'The worktree was removed, but its branch was kept.';
const PARTIAL_OTHER = 'Part of it was removed and the rest was kept.';
const LOST_TEXT =
  'The cleanup is no longer running, so its outcome is not known here. Rescan to see what changed.';

/** What the sheet shows for one item of the run. */
export interface RunRow {
  itemId: ItemId;
  label: string;
  view: RunItemView;
}

interface StateDisplay {
  /** Decorative; the label beside it carries the meaning. */
  icon: string;
  label: string;
  tone: 'idle' | 'busy' | 'ok' | 'warn' | 'error';
}

const REASON_TEXT: Record<ExecReason, string> = {
  not_confirmed: 'it was not confirmed',
  cancelled: 'cancelled',
  primary: 'it is a primary checkout',
  changed: 'it changed since the plan was made',
  in_use: 'something is using it',
  unmounted: 'its disk is not mounted',
  blocked: 'it is protected',
  command_failed: 'the command failed',
};

const DEFAULT_SKIP_REASON: Record<
  'skipped_changed' | 'skipped_blocked' | 'skipped_cancelled',
  ExecReason
> = {
  skipped_changed: 'changed',
  skipped_blocked: 'blocked',
  skipped_cancelled: 'cancelled',
};

export function isDockerItem(itemId: ItemId): boolean {
  return parseItemId(itemId)?.kind === 'docker';
}

export function stateDisplay(state: ItemRunState, reason: ExecReason | undefined): StateDisplay {
  switch (state) {
    case 'pending':
      return { icon: '○', label: 'Waiting', tone: 'idle' };
    case 'running':
      return { icon: '◔', label: 'Deleting…', tone: 'busy' };
    case 'removed':
      return { icon: '✓', label: 'Removed', tone: 'ok' };
    case 'already_gone':
      return { icon: '✓', label: 'Already gone', tone: 'ok' };
    case 'partial':
      return { icon: '!', label: 'Partly removed', tone: 'warn' };
    case 'failed':
      return { icon: '✕', label: 'Failed', tone: 'error' };
    case 'skipped_changed':
    case 'skipped_blocked':
    case 'skipped_cancelled':
      return {
        icon: '–',
        label: `Skipped (${REASON_TEXT[reason ?? DEFAULT_SKIP_REASON[state]]})`,
        tone: 'warn',
      };
  }
}

const TONE_CLASS: Record<StateDisplay['tone'], string> = {
  idle: styles.runIdle ?? '',
  busy: styles.runBusy ?? '',
  ok: styles.runOk ?? '',
  warn: styles.runWarn ?? '',
  error: styles.runError ?? '',
};

function detailFor(row: RunRow, action: CleanupAction): string | null {
  const { state, stderrSummary } = row.view;
  if (state === 'failed') return stderrSummary && stderrSummary !== '' ? stderrSummary : null;
  if (state === 'partial') {
    const explanation = partialMeansGone(row.itemId, action) ? PARTIAL_WORKTREE : PARTIAL_OTHER;
    return stderrSummary && stderrSummary !== '' ? `${explanation} ${stderrSummary}` : explanation;
  }
  return null;
}

const FINISHED_STATES: readonly ItemRunState[] = [
  'removed',
  'already_gone',
  'partial',
  'failed',
  'skipped_changed',
  'skipped_blocked',
  'skipped_cancelled',
];

export function finishedCount(rows: readonly RunRow[]): number {
  return rows.filter((row) => FINISHED_STATES.includes(row.view.state)).length;
}

/**
 * What Retry failed re-plans: failed items, and partial ones that still exist. A worktree whose
 * removal was partial is gone (only its branch was kept), so it cannot be planned again.
 * skipped_changed needs a fresh queue plan.
 */
export function retryableIds(rows: readonly RunRow[], action: CleanupAction = 'remove'): ItemId[] {
  return rows
    .filter(
      (row) =>
        row.view.state === 'failed' ||
        (row.view.state === 'partial' && !partialMeansGone(row.itemId, action)),
    )
    .map((row) => row.itemId);
}

interface ResultCounts {
  removed: number;
  partial: number;
  failed: number;
  skipped: number;
}

export function countResults(rows: readonly RunRow[]): ResultCounts {
  const counts: ResultCounts = { removed: 0, partial: 0, failed: 0, skipped: 0 };
  for (const { view } of rows) {
    if (view.state === 'removed' || view.state === 'already_gone') counts.removed += 1;
    else if (view.state === 'partial') counts.partial += 1;
    else if (view.state === 'failed') counts.failed += 1;
    else if (view.state.startsWith('skipped')) counts.skipped += 1;
  }
  return counts;
}

/** The sentence announced through the live region when the run ends. */
export function resultSummary(rows: readonly RunRow[]): string {
  const { removed, partial, failed, skipped } = countResults(rows);
  const parts = [`${removed} removed`];
  if (partial > 0) parts.push(`${partial} partly removed`);
  if (failed > 0) parts.push(`${failed} failed`);
  if (skipped > 0) parts.push(`${skipped} skipped`);
  return `Cleanup finished: ${parts.join(', ')}.`;
}

/** Freed-size sentences: measured worktree bytes, and the Docker VM caveat only if Docker ran. */
export function freedLines(rows: readonly RunRow[], result: CleanupRunResult): string[] {
  const ran = (docker: boolean): boolean =>
    rows.some(
      (row) =>
        isDockerItem(row.itemId) === docker &&
        (row.view.state === 'removed' || row.view.state === 'partial'),
    );
  const lines: string[] = [];
  if (ran(false)) lines.push(`Freed ${formatBytes(result.worktreeFreedBytes)} from worktrees.`);
  if (ran(true)) {
    lines.push(
      `Docker reclaimed ${formatBytes(result.dockerReclaimedBytes)} inside its VM; ${DOCKER_VM_NOTE}`,
    );
  }
  return lines;
}

export interface SheetRunViewProps {
  phase: 'executing' | 'result';
  titleId: string;
  rows: readonly RunRow[];
  /** The action the run was planned with; decides what a partial result means. */
  action: CleanupAction;
  result: CleanupRunResult | null;
  cancelling: boolean;
  lost: boolean;
  onCancel: () => void;
  onClose: () => void;
  onRescan: () => void;
  /** Re-plans the failed and partly removed items. */
  onRetry: () => void;
  /** A Retry failed request is in flight. */
  retrying: boolean;
  /** Why the last Retry failed, if it did. */
  retryError: string | null;
}

/** The sheet's Executing and Result states: per-item progress, then what was freed. */
export function SheetRunView({
  phase,
  titleId,
  rows,
  action,
  result,
  cancelling,
  lost,
  onCancel,
  onClose,
  onRescan,
  onRetry,
  retrying,
  retryError,
}: SheetRunViewProps): ReactNode {
  const headingRef = useRef<HTMLHeadingElement>(null);

  // Focus follows the state: the heading is a programmatic-only stop, so a keyboard or screen
  // reader user lands on what changed instead of on a control that no longer exists.
  useEffect(() => {
    headingRef.current?.focus();
  }, [phase]);

  const executing = phase === 'executing';
  const counts = countResults(rows);
  const heading = executing
    ? rows.length > 0
      ? `Deleting ${plural(rows.length, 'item', 'items')}…`
      : 'Deleting…'
    : counts.skipped > 0 && rows.some((row) => row.view.state === 'skipped_cancelled')
      ? 'Cleanup stopped'
      : 'Cleanup finished';

  return (
    <>
      <header className={styles.header}>
        <h2 id={titleId} ref={headingRef} tabIndex={-1} className={styles.title}>
          {heading}
        </h2>
        {executing ? (
          <p className={styles.runProgress}>
            {finishedCount(rows)} of {rows.length} finished
          </p>
        ) : null}
      </header>

      <div className={styles.body} role="region" aria-label="Cleanup progress" tabIndex={0}>
        {!executing && result ? (
          <div className={styles.resultSummary}>
            <p>{resultSummary(rows)}</p>
            {freedLines(rows, result).map((line) => (
              <p key={line}>{line}</p>
            ))}
          </div>
        ) : null}
        {!executing && retryError ? (
          <p role="alert" className={styles.resultNote}>
            {retryError}
          </p>
        ) : null}
        {!executing && !result && lost ? <p className={styles.resultNote}>{LOST_TEXT}</p> : null}

        <ul className={styles.runList}>
          {rows.map((row) => {
            const display = stateDisplay(row.view.state, row.view.reason);
            const detail = detailFor(row, action);
            return (
              <li key={row.itemId} className={styles.runItem}>
                <span className={styles.itemName}>{row.label}</span>
                <span className={cx(styles.runState, TONE_CLASS[display.tone])}>
                  <span aria-hidden="true" className={styles.runIcon}>
                    {display.icon}
                  </span>
                  {display.label}
                </span>
                {detail ? <p className={styles.runDetail}>{detail}</p> : null}
              </li>
            );
          })}
        </ul>
      </div>

      <footer className={styles.actions}>
        <div className={styles.summary} />
        {executing ? (
          <button
            type="button"
            className={styles.secondary}
            disabled={cancelling}
            onClick={onCancel}
          >
            {cancelling ? CANCELLING_LABEL : 'Cancel'}
          </button>
        ) : (
          <>
            {retryableIds(rows, action).length > 0 ? (
              <button
                type="button"
                className={styles.secondary}
                disabled={retrying}
                onClick={onRetry}
              >
                Retry failed
              </button>
            ) : null}
            <button type="button" className={styles.secondary} onClick={onRescan}>
              Rescan
            </button>
            <button type="button" className={styles.danger} onClick={onClose}>
              Close
            </button>
          </>
        )}
      </footer>
    </>
  );
}
