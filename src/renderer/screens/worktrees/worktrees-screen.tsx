import { useMemo, useState, type ReactNode } from 'react';
import type { ItemId, WorktreeItem } from '@shared/contracts';
import { formatBytes } from '@lib/format/format';
import { cx } from '../../components/cx';
import { SelectionBar } from '../../components/selection-bar';
import { StatusMessage } from '../../components/status-message';
import { nextSort } from '../../components/table/sortable-header';
import { useClient } from '../../ipc/client';
import { useScanStore } from '../../state/scan-store';
import { useSettingsStore } from '../../state/settings-store';
import { useUiStore } from '../../state/ui-store';
import { WorktreeDetailPanel } from './worktree-detail-panel';
import {
  DEFAULT_SORT,
  FILTERS,
  filterCounts,
  matchesFilter,
  queueLabel,
  sortWorktrees,
  type WorktreeFilter,
  type WorktreeSort,
  type WorktreeSortKey,
} from './worktree-format';
import { WorktreeTable } from './worktree-table';
import styles from './worktrees.module.css';

/** New columns sort size largest-first and everything else A to Z / oldest-first. */
function firstDirection(key: WorktreeSortKey): WorktreeSort['direction'] {
  return key === 'size' ? 'descending' : 'ascending';
}

export function WorktreesScreen(): ReactNode {
  const client = useClient();
  const result = useScanStore((state) => state.result);
  const scanStatus = useScanStore((state) => state.status);
  const selection = useUiStore((state) => state.selection.worktrees);
  const setSelection = useUiStore((state) => state.setSelection);
  const clearSelection = useUiStore((state) => state.clearSelection);
  const addToQueue = useUiStore((state) => state.addToQueue);
  const setRoute = useUiStore((state) => state.setRoute);
  const summaryAutoGenerate = useSettingsStore((state) => state.summaryAutoGenerate);

  const [filter, setFilter] = useState<WorktreeFilter>('all');
  const [sort, setSort] = useState<WorktreeSort>(DEFAULT_SORT);
  const [activeId, setActiveId] = useState<ItemId | null>(null);
  const [addedCount, setAddedCount] = useState<number | null>(null);

  const all = useMemo<readonly WorktreeItem[]>(() => result?.worktrees ?? [], [result]);
  const counts = useMemo(() => filterCounts(all), [all]);
  const rows = useMemo(
    () =>
      sortWorktrees(
        all.filter((item) => matchesFilter(item, filter)),
        sort,
      ),
    [all, filter, sort],
  );
  const totalBytes = useMemo(
    () => all.reduce((sum, item) => sum + (item.sizeBytes ?? 0), 0),
    [all],
  );
  const selected = useMemo(
    () => all.filter((item) => item.safety.removable && selection.has(item.itemId)),
    [all, selection],
  );
  const selectedBytes = selected.reduce((sum, item) => sum + (item.sizeBytes ?? 0), 0);

  const now = result?.scannedAt ?? 0;
  const effectiveActive = all.some((item) => item.itemId === activeId) ? activeId : null;

  const toggleRow = (itemId: ItemId): void => {
    const next = new Set(selection);
    if (!next.delete(itemId)) next.add(itemId);
    setSelection('worktrees', next);
    setAddedCount(null);
  };

  const toggleAll = (selectAll: boolean): void => {
    const next = new Set(selection);
    for (const item of rows) {
      if (!item.safety.removable) continue;
      if (selectAll) next.add(item.itemId);
      else next.delete(item.itemId);
    }
    setSelection('worktrees', next);
    setAddedCount(null);
  };

  const addSelected = (): void => {
    addToQueue(
      selected.map((item) => ({
        itemId: item.itemId,
        label: queueLabel(item),
        sizeBytes: item.sizeBytes,
        override: false,
      })),
    );
    clearSelection('worktrees');
    setAddedCount(selected.length);
  };

  const rescan = (): void => {
    void client.scanStart({ force: true }).then((outcome) => {
      const scan = useScanStore.getState();
      if (!outcome.ok) scan.setError(outcome.error);
      else if (outcome.value.status !== 'cached') scan.setStarting();
    });
  };

  const onlyPrimaries = all.every((item) => item.flags.primary);

  let body: ReactNode;
  if (!result) {
    body = (
      <p className={styles.muted} role="status">
        {scanStatus === 'running' ? 'Scanning for worktrees…' : 'No scan results yet.'}
      </p>
    );
  } else if (all.length === 0) {
    body = (
      <StatusMessage
        variant="empty"
        title="No repositories found"
        description="Add the folders where your projects live in Settings, then scan again."
        action={{
          label: 'Open Settings',
          onClick: () => {
            setRoute('settings');
          },
          primary: true,
        }}
      />
    );
  } else if (onlyPrimaries) {
    body = (
      <StatusMessage
        variant="empty"
        title="No worktrees besides your main checkouts"
        description="Nothing extra is taking up space here. Extra worktrees show up after a rescan."
        action={{ label: 'Rescan', onClick: rescan, primary: true }}
      />
    );
  } else {
    body = (
      <>
        <div className={styles.filters} role="group" aria-label="Filter">
          {FILTERS.map(({ id, label }) => (
            <button
              key={id}
              type="button"
              className={cx(styles.chip, id !== 'all' && styles[`chip_${id}`])}
              aria-pressed={filter === id}
              onClick={() => {
                setFilter(id);
              }}
            >
              <span>{label}</span> <span className={styles.chipCount}>{counts[id]}</span>
            </button>
          ))}
        </div>
        {rows.length === 0 ? (
          <StatusMessage
            variant="empty"
            title="No worktrees match this filter"
            description="Try another filter, or show everything."
            action={{
              label: 'Show all',
              onClick: () => {
                setFilter('all');
              },
              primary: true,
            }}
          />
        ) : (
          <WorktreeTable
            rows={rows}
            selection={selection}
            activeId={effectiveActive}
            sort={sort}
            now={now}
            summaryAutoGenerate={summaryAutoGenerate}
            onSort={(key) => {
              setSort((current) => nextSort(current, key, firstDirection(key)));
            }}
            onToggleRow={toggleRow}
            onToggleAll={toggleAll}
            onActivate={setActiveId}
          />
        )}
        <SelectionBar
          label="Worktree selection"
          count={selected.length}
          totalBytes={selectedBytes}
          onAdd={addSelected}
          onClear={() => {
            clearSelection('worktrees');
          }}
        />
        {addedCount !== null ? (
          <p className={styles.status} role="status">
            {`Added ${addedCount} ${addedCount === 1 ? 'worktree' : 'worktrees'} to the cleanup queue.`}
          </p>
        ) : null}
      </>
    );
  }

  return (
    <section className={styles.screen} aria-labelledby="screen-title">
      <div className={styles.head}>
        <div className={styles.headText}>
          <h1 id="screen-title" className={styles.title}>
            {result ? `${all.length} worktrees · ${formatBytes(totalBytes)}` : 'Worktrees'}
          </h1>
          <p className={styles.hint}>
            Sizes include node_modules and build output, and are upper bounds when files are shared.
          </p>
        </div>
      </div>
      <div className={styles.layout}>
        <div className={styles.listColumn}>{body}</div>
        <WorktreeDetailPanel
          itemId={effectiveActive}
          scannedAt={result?.scannedAt ?? null}
          now={now}
        />
      </div>
    </section>
  );
}
