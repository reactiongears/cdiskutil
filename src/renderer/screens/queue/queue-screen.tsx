import { useMemo, useRef, useState, type ReactNode } from 'react';
import { parseItemId, type AppError, type ItemId, type Verdict } from '@shared/contracts';
import { formatBytes } from '@lib/format/format';
import { cx } from '../../components/cx';
import { RETURN_FOCUS_REVIEW } from '../../components/confirm-sheet/use-dialog-focus';
import { rememberPlan } from '../../components/confirm-sheet/plan-registry';
import { StatusMessage } from '../../components/status-message';
import { useClient } from '../../ipc/client';
import { useScanStore } from '../../state/scan-store';
import { useUiStore } from '../../state/ui-store';
import layout from '../../styles/layout.module.css';
import styles from './queue.module.css';

const DOCKER_KIND_LABEL = {
  image: 'Docker image',
  container: 'Docker container',
  volume: 'Docker volume',
  action: 'Docker cleanup',
} as const;

function kindLabel(itemId: ItemId): string {
  const parsed = parseItemId(itemId);
  if (!parsed) return 'Item';
  return parsed.kind === 'worktree' ? 'Worktree' : DOCKER_KIND_LABEL[parsed.dockerKind];
}

const REQUEST_FAILED: AppError = {
  code: 'INTERNAL',
  message: 'The plan could not be created. Try again.',
};

/**
 * The cleanup queue: what the user has set aside, with Review and delete, which asks main for a
 * plan and opens the confirmation sheet over it.
 */
export function QueueScreen(): ReactNode {
  const client = useClient();
  const queue = useUiStore((state) => state.cleanupQueue);
  const removeFromQueue = useUiStore((state) => state.removeFromQueue);
  const openSheet = useUiStore((state) => state.openSheet);
  const sheetOpen = useUiStore((state) => state.sheet !== null);
  const scan = useScanStore((state) => state.result);

  const [withBranch, setWithBranch] = useState(false);
  const [creating, setCreating] = useState(false);
  const inFlight = useRef(false);
  const [error, setError] = useState<AppError | null>(null);

  const entries = useMemo(() => [...queue.values()], [queue]);
  const verdicts = useMemo(() => {
    const map = new Map<ItemId, Verdict>();
    for (const item of [...(scan?.worktrees ?? []), ...(scan?.dockerItems ?? [])]) {
      map.set(item.itemId, item.safety.verdict);
    }
    return map;
  }, [scan]);

  const empty = entries.length === 0;
  const total = entries.reduce((sum, entry) => sum + (entry.sizeBytes ?? 0), 0);

  const review = async (): Promise<void> => {
    // The ref closes the gap before `creating` re-renders, so a double click makes one plan.
    if (empty || sheetOpen || inFlight.current) return;
    inFlight.current = true;
    const itemIds = entries.map((entry) => entry.itemId);
    const action = withBranch ? 'remove_with_branch' : 'remove';
    setCreating(true);
    setError(null);
    try {
      const created = await client.planCreate({ itemIds, action });
      if (created.ok) {
        rememberPlan(created.value.planId, { itemIds, action });
        openSheet({ source: 'queue', planId: created.value.planId });
      } else {
        setError(created.error);
      }
    } catch {
      setError(REQUEST_FAILED);
    } finally {
      inFlight.current = false;
      setCreating(false);
    }
  };

  return (
    <section className={layout.screen} aria-labelledby="screen-title">
      <h1 id="screen-title" className={layout.screenTitle}>
        Cleanup queue
      </h1>
      <p className={layout.screenHint}>
        Nothing is deleted from here. Review and delete shows exactly what would run first.
      </p>

      {error ? (
        <StatusMessage
          variant="error"
          title="The plan could not be created"
          description={error.message}
        />
      ) : null}

      {empty ? (
        <StatusMessage
          variant="empty"
          title="Your cleanup queue is empty"
          description="Select worktrees or Docker items and choose Add to cleanup queue."
        />
      ) : (
        <div className={styles.tableWrap}>
          <table className={styles.table}>
            <caption className={styles.srOnly}>Items in the cleanup queue</caption>
            <thead>
              <tr>
                <th scope="col">Item</th>
                <th scope="col">Kind</th>
                <th scope="col">Verdict</th>
                <th scope="col" className={styles.sizeCell}>
                  Size
                </th>
                <th scope="col">
                  <span className={styles.srOnly}>Remove from queue</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {entries.map((entry) => {
                const verdict = verdicts.get(entry.itemId);
                return (
                  <tr key={entry.itemId}>
                    <th scope="row" className={styles.nameCell}>
                      {entry.label}
                    </th>
                    <td>{kindLabel(entry.itemId)}</td>
                    <td>
                      {verdict ? (
                        <span className={cx(styles.badge, styles[`badge_${verdict}`])}>
                          {verdict}
                        </span>
                      ) : null}
                    </td>
                    <td className={styles.sizeCell}>
                      {formatBytes(entry.sizeBytes, { upTo: true })}
                    </td>
                    <td className={styles.removeCell}>
                      <button
                        type="button"
                        className={styles.remove}
                        aria-label={`Remove ${entry.label} from the queue`}
                        onClick={() => {
                          removeFromQueue([entry.itemId]);
                        }}
                      >
                        Remove
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      <div className={styles.toolbar}>
        <label className={styles.toggle}>
          <input
            type="checkbox"
            className={styles.checkbox}
            checked={withBranch}
            onChange={(event) => {
              setWithBranch(event.target.checked);
            }}
          />
          <span>Also delete merged branches</span>
        </label>
        <div className={styles.total}>
          {empty
            ? 'No items'
            : `${entries.length} ${entries.length === 1 ? 'item' : 'items'} · ${formatBytes(total, { upTo: true })}`}
        </div>
        <button
          type="button"
          className={styles.review}
          disabled={empty || creating || sheetOpen}
          aria-busy={creating}
          data-return-focus={RETURN_FOCUS_REVIEW}
          onClick={() => void review()}
        >
          Review and delete
        </button>
      </div>
    </section>
  );
}
