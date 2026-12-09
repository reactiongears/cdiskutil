import { useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import type { ItemId, WorktreeItem } from '@shared/contracts';
import { formatBytes, formatRelativeTime, middleEllipsis } from '@lib/format/format';
import { reasonCopy } from '@lib/safety/display';
import { cx } from '../../components/cx';
import { SelectAllCheckbox } from '../../components/table/select-all-checkbox';
import { SortableHeader } from '../../components/table/sortable-header';
import { useVirtualRows, type VirtualRowAttrs } from '../../components/table/use-virtual-rows';
import { VirtualSpacer } from '../../components/table/virtual-spacer';
import { useKeyedResource } from '../../hooks/use-keyed-resource';
import { useClient } from '../../ipc/client';
import {
  badgeText,
  detachedLabel,
  gitFacts,
  shortDate,
  stateFacts,
  summaryKey,
  type WorktreeSort,
  type WorktreeSortKey,
} from './worktree-format';
import styles from './worktrees.module.css';

const PATH_MAX_CHARS = 44;
const COLUMN_COUNT = 6;

export interface WorktreeTableProps {
  rows: readonly WorktreeItem[];
  selection: ReadonlySet<ItemId>;
  activeId: ItemId | null;
  sort: WorktreeSort;
  /** Epoch ms that relative ages are measured against. */
  now: number;
  /** false: no summary:get call is made on its own; cells show git facts. */
  summaryAutoGenerate: boolean;
  onSort: (key: WorktreeSortKey) => void;
  onToggleRow: (itemId: ItemId) => void;
  onToggleAll: (selectAll: boolean) => void;
  onActivate: (itemId: ItemId) => void;
}

/** True once the element has scrolled into view (or at once where IntersectionObserver is absent). */
function useSeen(): [RefObject<HTMLTableCellElement | null>, boolean] {
  const ref = useRef<HTMLTableCellElement>(null);
  const [seen, setSeen] = useState(typeof IntersectionObserver === 'undefined');
  useEffect(() => {
    const element = ref.current;
    if (seen || !element) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        setSeen(true);
        observer.disconnect();
      }
    });
    observer.observe(element);
    return () => {
      observer.disconnect();
    };
  }, [seen]);
  return [ref, seen];
}

function SummaryCell({
  item,
  now,
  enabled,
}: {
  item: WorktreeItem;
  now: number;
  enabled: boolean;
}): ReactNode {
  const client = useClient();
  const [ref, seen] = useSeen();
  const summary = useKeyedResource(enabled && seen ? summaryKey(item) : null, () =>
    client.summaryGet(item.itemId),
  );
  const facts = gitFacts(item, now);

  let content: ReactNode = facts;
  if (enabled && seen) {
    if (summary.data?.state === 'ready') content = summary.data.oneLine;
    else if (summary.status === 'loading') {
      content = <span className={styles.muted}>Loading summary…</span>;
    }
  }
  return (
    <td ref={ref} className={styles.summaryCell}>
      {content}
    </td>
  );
}

function Row({
  item,
  selected,
  active,
  now,
  summaryAutoGenerate,
  rowAttrs,
  onToggleRow,
  onActivate,
}: {
  item: WorktreeItem;
  selected: boolean;
  active: boolean;
  now: number;
  summaryAutoGenerate: boolean;
  rowAttrs: VirtualRowAttrs;
  onToggleRow: (itemId: ItemId) => void;
  onActivate: (itemId: ItemId) => void;
}): ReactNode {
  const name = `${item.repo}/${detachedLabel(item)}`;
  const removable = item.safety.removable;
  const reasonId = `wt-reason-${item.itemId}`;
  const badge = badgeText(item);
  const facts = stateFacts(item);
  return (
    <tr className={cx(selected && styles.rowSelected, active && styles.rowActive)} {...rowAttrs}>
      <td className={styles.checkCell}>
        <input
          type="checkbox"
          className={styles.checkbox}
          aria-label={`Select ${name}`}
          aria-describedby={removable ? undefined : reasonId}
          checked={selected}
          disabled={!removable}
          onChange={() => {
            onToggleRow(item.itemId);
          }}
        />
        {removable ? null : (
          <span id={reasonId} className={styles.srOnly}>
            {item.safety.reasons.map((reason) => reasonCopy(reason)).join(' ')}
          </span>
        )}
      </td>
      <th scope="row" className={styles.nameCell}>
        <button
          type="button"
          className={styles.nameButton}
          aria-current={active ? 'true' : undefined}
          onClick={() => {
            onActivate(item.itemId);
          }}
        >
          <span className={styles.repo}>{item.repo}</span>
          <span className={styles.branch}>{detachedLabel(item)}</span>
          <span className={styles.path} title={item.path}>
            {middleEllipsis(item.path, PATH_MAX_CHARS)}
          </span>
        </button>
      </th>
      <td>
        <div className={styles.stateCell}>
          <span className={cx(styles.badge, styles[`badge_${badge.key}`])}>{badge.label}</span>
          {facts ? <span className={styles.facts}>{facts}</span> : null}
        </div>
      </td>
      <td>
        <div className={styles.stateCell}>
          <span>{formatRelativeTime(item.lastTouched, now)}</span>
          <span className={styles.facts}>{shortDate(item.lastTouched)}</span>
        </div>
      </td>
      <SummaryCell item={item} now={now} enabled={summaryAutoGenerate} />
      <td className={styles.sizeCell}>{formatBytes(item.sizeBytes, { upTo: true })}</td>
    </tr>
  );
}

/** The worktree table: sortable columns, a select-all header, one row per worktree. */
export function WorktreeTable({
  rows,
  selection,
  activeId,
  sort,
  now,
  summaryAutoGenerate,
  onSort,
  onToggleRow,
  onToggleAll,
  onActivate,
}: WorktreeTableProps): ReactNode {
  const selectable = rows.filter((row) => row.safety.removable);
  const selectedCount = selectable.filter((row) => selection.has(row.itemId)).length;
  const getKey = useCallback((index: number) => rows[index]?.itemId ?? String(index), [rows]);
  const virtual = useVirtualRows(rows.length, getKey);
  return (
    <div
      ref={virtual.scrollRef}
      className={cx(styles.tableWrap, virtual.wrapClassName)}
      role="region"
      aria-label="Worktrees table"
      tabIndex={0}
    >
      <table className={styles.table} aria-rowcount={virtual.ariaRowCount}>
        <caption className={styles.srOnly}>Worktrees</caption>
        <thead className={virtual.headClassName}>
          <tr aria-rowindex={virtual.ariaRowCount ? 1 : undefined}>
            <th scope="col" className={styles.checkCell}>
              <SelectAllCheckbox
                label="Select all worktrees"
                selectableCount={selectable.length}
                selectedCount={selectedCount}
                onToggle={onToggleAll}
              />
            </th>
            <SortableHeader columnKey="worktree" label="Worktree" sort={sort} onSort={onSort} />
            <th scope="col">Git state</th>
            <SortableHeader
              columnKey="lastTouched"
              label="Last touched"
              sort={sort}
              onSort={onSort}
            />
            <th scope="col">What it was about</th>
            <SortableHeader columnKey="size" label="Size" sort={sort} onSort={onSort} alignEnd />
          </tr>
        </thead>
        <tbody>
          {virtual.virtualized ? (
            <VirtualSpacer height={virtual.topPad} colSpan={COLUMN_COUNT} />
          ) : null}
          {virtual.indexes.map((index) => {
            const item = rows[index];
            if (!item) return null;
            return (
              <Row
                key={item.itemId}
                item={item}
                selected={selection.has(item.itemId)}
                active={item.itemId === activeId}
                now={now}
                summaryAutoGenerate={summaryAutoGenerate}
                rowAttrs={virtual.rowAttrs(index)}
                onToggleRow={onToggleRow}
                onActivate={onActivate}
              />
            );
          })}
          {virtual.virtualized ? (
            <VirtualSpacer height={virtual.bottomPad} colSpan={COLUMN_COUNT} />
          ) : null}
        </tbody>
      </table>
    </div>
  );
}
