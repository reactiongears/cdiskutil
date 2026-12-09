import { useEffect, useState, type ReactNode } from 'react';
import type { CleanupPlan, PlanItem, PlanItemKind } from '@shared/contracts';
import { formatBytes } from '@lib/format/format';
import { useClient } from '../../ipc/client';
import { useScanStore } from '../../state/scan-store';
import { useUiStore } from '../../state/ui-store';
import styles from './chat.module.css';

export const OUTDATED_PLAN_TEXT = 'Plan is out of date — ask again';

/** setTimeout cannot hold a delay beyond a signed 32-bit integer. */
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

const KIND_LABEL: Record<PlanItemKind, string> = {
  worktree: 'Worktree',
  docker_image: 'Docker image',
  docker_container: 'Docker container',
  docker_volume: 'Docker volume',
  docker_action: 'Docker cleanup',
};

type PlanView =
  { status: 'loading' } | { status: 'ready'; plan: CleanupPlan } | { status: 'outdated' };

function itemSize(item: PlanItem): number | null {
  return item.sizeBytes ?? item.reclaimableBytes ?? null;
}

function totalLabel(items: readonly PlanItem[]): string {
  const sizes = items.map(itemSize);
  const known = sizes.filter((size): size is number => size !== null);
  if (known.length === 0) return formatBytes(null);
  const sum = formatBytes(known.reduce((total, size) => total + size, 0));
  return known.length < sizes.length ? `${sum}+` : sum;
}

export interface PlanCardProps {
  planId: string;
  /** Lets the user ask Claude to change the plan; the button is omitted without it. */
  onEdit?: () => void;
}

/**
 * Shows a plan Claude proposed. The card only fetches and displays it: the confirmation sheet
 * opens when the user clicks "Review and delete", never on its own, and the cleanup queue is
 * left untouched.
 */
export function PlanCard({ planId, onEdit }: PlanCardProps): ReactNode {
  const client = useClient();
  const openSheet = useUiStore((state) => state.openSheet);
  // A rescan can make the plan stale, so the card asks main again after each one.
  const scannedAt = useScanStore((state) => state.scannedAt);
  const [view, setView] = useState<PlanView>({ status: 'loading' });

  useEffect(() => {
    let active = true;
    client
      .planGet(planId)
      .then((result) => {
        if (!active) return;
        setView(
          !result.ok || result.value.stale || result.value.expiresAt <= Date.now()
            ? { status: 'outdated' }
            : { status: 'ready', plan: result.value },
        );
      })
      .catch(() => {
        if (active) setView({ status: 'outdated' });
      });
    return () => {
      active = false;
    };
  }, [client, planId, scannedAt]);

  const expiresAt = view.status === 'ready' ? view.plan.expiresAt : null;
  useEffect(() => {
    if (expiresAt === null) return undefined;
    const remaining = expiresAt - Date.now();
    if (remaining > MAX_TIMEOUT_MS) return undefined;
    const timer = setTimeout(
      () => {
        setView({ status: 'outdated' });
      },
      Math.max(remaining, 0),
    );
    return () => {
      clearTimeout(timer);
    };
  }, [expiresAt]);

  const review = (): void => {
    if (view.status !== 'ready') return;
    if (view.plan.expiresAt <= Date.now()) {
      setView({ status: 'outdated' });
      return;
    }
    openSheet({ source: 'chat', planId });
  };

  return (
    <section className={styles.plan} aria-label="Cleanup plan">
      <div className={styles.planHeader}>
        <h3 className={styles.planTitle}>Cleanup plan</h3>
        {view.status === 'ready' ? (
          <span className={styles.planTotal}>{totalLabel(view.plan.items)}</span>
        ) : null}
      </div>

      {view.status === 'loading' ? <p className={styles.planNote}>Loading plan…</p> : null}
      {view.status === 'outdated' ? (
        <p className={styles.planOutdated} role="status">
          {OUTDATED_PLAN_TEXT}
        </p>
      ) : null}
      {view.status === 'ready' ? (
        <>
          <ul className={styles.planItems} tabIndex={0} aria-label="Plan items">
            {view.plan.items.map((item) => (
              <li key={item.itemId} className={styles.planItem}>
                <span
                  className={item.kind === 'worktree' ? styles.dotWorktree : styles.dotDocker}
                  aria-hidden="true"
                >
                  ●
                </span>
                <span className={styles.srOnly}>{KIND_LABEL[item.kind]}: </span>
                <span
                  className={item.kind === 'worktree' ? styles.planLabelMono : styles.planLabel}
                  title={item.label}
                >
                  {item.label}
                </span>
                <span className={styles.planSize}>{formatBytes(itemSize(item))}</span>
              </li>
            ))}
          </ul>
          <p className={styles.planNote}>Planned by Claude. Nothing runs until you confirm.</p>
        </>
      ) : null}

      <div className={styles.planActions}>
        <button
          type="button"
          className={styles.primary}
          disabled={view.status !== 'ready'}
          onClick={review}
        >
          Review and delete
        </button>
        {view.status === 'ready' && onEdit ? (
          <button type="button" className={styles.secondary} onClick={onEdit}>
            Edit plan
          </button>
        ) : null}
      </div>
    </section>
  );
}
