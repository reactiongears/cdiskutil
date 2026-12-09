import { useCallback, type ReactNode } from 'react';
import type { DockerItem, ItemId } from '@shared/contracts';
import { formatBytes } from '@lib/format/format';
import { reasonCopy } from '@lib/safety/display';
import { cx } from '../../components/cx';
import { SelectAllCheckbox } from '../../components/table/select-all-checkbox';
import { SortableHeader } from '../../components/table/sortable-header';
import {
  useVirtualRows,
  type VirtualRowAttrs,
  type VirtualRows,
} from '../../components/table/use-virtual-rows';
import { VirtualSpacer } from '../../components/table/virtual-spacer';
import {
  activity,
  displayName,
  reasonId,
  shortId,
  stateLabel,
  usedBy,
  verdictLabel,
  type DockerSort,
  type DockerSortKey,
} from './docker-format';
import styles from './docker.module.css';

const OBJECT_COLUMNS = 6;
const CONTAINER_COLUMNS = 5;
const VERDICT_ICON = { Safe: '✓', Review: '?', Keep: '◆' } as const;

export interface DockerTableProps {
  rows: readonly DockerItem[];
  selection: ReadonlySet<ItemId>;
  activeId: ItemId | null;
  onToggleRow: (itemId: ItemId) => void;
  onToggleAll: (selectAll: boolean) => void;
  onActivate: (itemId: ItemId) => void;
}

export interface SortableDockerTableProps extends DockerTableProps {
  sort: DockerSort;
  /** Epoch ms that relative ages are measured against. */
  now: number;
  onSort: (key: DockerSortKey) => void;
}

interface RowProps {
  item: DockerItem;
  selected: boolean;
  active: boolean;
  rowAttrs?: VirtualRowAttrs;
  onToggleRow: (itemId: ItemId) => void;
  onActivate: (itemId: ItemId) => void;
}

/** Why a row cannot be selected; the checkbox's aria-describedby points at it. */
function BlockedReason({ item }: { item: DockerItem }): ReactNode {
  if (item.safety.removable) return null;
  const text =
    item.safety.reasons.length > 0
      ? item.safety.reasons.map((reason) => reasonCopy(reason)).join(' ')
      : 'It cannot be removed right now.';
  return (
    <span id={reasonId(item)} className={styles.reasonLine}>
      {text}
    </span>
  );
}

function CheckCell({
  item,
  selected,
  onToggleRow,
}: Pick<RowProps, 'item' | 'selected' | 'onToggleRow'>): ReactNode {
  const removable = item.safety.removable;
  return (
    <td className={styles.checkCell}>
      <input
        type="checkbox"
        className={styles.checkbox}
        aria-label={`Select ${displayName(item)}`}
        aria-describedby={removable ? undefined : reasonId(item)}
        checked={selected}
        disabled={!removable}
        onChange={() => {
          onToggleRow(item.itemId);
        }}
      />
    </td>
  );
}

function NameCell({
  item,
  active,
  caption,
  onActivate,
}: {
  item: DockerItem;
  active: boolean;
  caption: string;
  onActivate: (itemId: ItemId) => void;
}): ReactNode {
  return (
    <th scope="row" className={styles.nameCell}>
      <button
        type="button"
        className={styles.nameButton}
        aria-current={active ? 'true' : undefined}
        onClick={() => {
          onActivate(item.itemId);
        }}
      >
        <span className={styles.name}>{item.name}</span>
        <span className={styles.caption}>{caption}</span>
      </button>
    </th>
  );
}

function VerdictCell({ item }: { item: DockerItem }): ReactNode {
  const { verdict, tile } = item.safety;
  return (
    <td>
      <div className={styles.stack}>
        <div className={styles.badgeRow}>
          <span className={cx(styles.verdict, styles[`verdict_${verdict}`])}>
            <span aria-hidden="true">{VERDICT_ICON[verdict]}</span>
            {verdictLabel(item)}
          </span>
          {tile === 'database' ? <span className={styles.dbBadge}>Database</span> : null}
        </div>
        <BlockedReason item={item} />
      </div>
    </td>
  );
}

function rowClass(selected: boolean, active: boolean): string {
  return cx(selected && styles.rowSelected, active && styles.rowActive);
}

function SelectHeader({
  label,
  rows,
  selection,
  onToggleAll,
}: {
  label: string;
  rows: readonly DockerItem[];
  selection: ReadonlySet<ItemId>;
  onToggleAll: (selectAll: boolean) => void;
}): ReactNode {
  const selectable = rows.filter((row) => row.safety.removable);
  return (
    <th scope="col" className={styles.checkCell}>
      <SelectAllCheckbox
        label={label}
        selectableCount={selectable.length}
        selectedCount={selectable.filter((row) => selection.has(row.itemId)).length}
        onToggle={onToggleAll}
      />
    </th>
  );
}

function TableFrame({
  label,
  virtual,
  children,
}: {
  label: string;
  /** Present on tables that may window their rows. */
  virtual?: VirtualRows;
  children: ReactNode;
}): ReactNode {
  return (
    <div
      ref={virtual?.scrollRef}
      className={cx(styles.tableWrap, virtual?.wrapClassName)}
      role="region"
      aria-label={`${label} table`}
      tabIndex={0}
    >
      <table className={styles.table} aria-rowcount={virtual?.ariaRowCount}>
        <caption className={styles.srOnly}>{label}</caption>
        {children}
      </table>
    </div>
  );
}

function SizeCell({ item }: { item: DockerItem }): ReactNode {
  return <td className={styles.sizeCell}>{formatBytes(item.sizeBytes)}</td>;
}

function volumeCaption(item: DockerItem): string {
  return item.meta.mountDestinations?.[0] ?? item.meta.driver ?? 'volume';
}

function imageCaption(item: DockerItem): string {
  const id = shortId(item.dockerId);
  return item.meta.dangling === true ? `Dangling · ${id}` : id;
}

function ObjectRow({
  item,
  selected,
  active,
  now,
  caption,
  rowAttrs,
  onToggleRow,
  onActivate,
}: RowProps & { now: number; caption: string }): ReactNode {
  const when = activity(item, now);
  return (
    <tr className={rowClass(selected, active)} {...rowAttrs}>
      <CheckCell item={item} selected={selected} onToggleRow={onToggleRow} />
      <NameCell item={item} active={active} caption={caption} onActivate={onActivate} />
      <td className={styles.usedBy}>{usedBy(item)}</td>
      <td>
        <div className={styles.stack}>
          <span>{when.age}</span>
          <span className={styles.caption}>{when.source}</span>
        </div>
      </td>
      <VerdictCell item={item} />
      <SizeCell item={item} />
    </tr>
  );
}

/** Windowing for a table of Docker rows, keyed by item id. */
function useDockerVirtualRows(rows: readonly DockerItem[]): VirtualRows {
  const getKey = useCallback((index: number) => rows[index]?.itemId ?? String(index), [rows]);
  return useVirtualRows(rows.length, getKey);
}

/** The header row's `aria-rowindex`; set only while the body is windowed. */
function headRowIndex(virtual: VirtualRows): number | undefined {
  return virtual.ariaRowCount ? 1 : undefined;
}

interface ObjectTableProps extends SortableDockerTableProps {
  label: string;
  selectAllLabel: string;
  nameHeader: string;
  usedByHeader: string;
  activityHeader: string;
  caption: (item: DockerItem) => string;
}

function ObjectTable({
  rows,
  selection,
  activeId,
  sort,
  now,
  label,
  selectAllLabel,
  nameHeader,
  usedByHeader,
  activityHeader,
  caption,
  onSort,
  onToggleRow,
  onToggleAll,
  onActivate,
}: ObjectTableProps): ReactNode {
  const virtual = useDockerVirtualRows(rows);
  return (
    <TableFrame label={label} virtual={virtual}>
      <thead className={virtual.headClassName}>
        <tr aria-rowindex={headRowIndex(virtual)}>
          <SelectHeader
            label={selectAllLabel}
            rows={rows}
            selection={selection}
            onToggleAll={onToggleAll}
          />
          <SortableHeader columnKey="name" label={nameHeader} sort={sort} onSort={onSort} />
          <th scope="col">{usedByHeader}</th>
          <SortableHeader columnKey="activity" label={activityHeader} sort={sort} onSort={onSort} />
          <th scope="col">Verdict</th>
          <SortableHeader columnKey="size" label="Size" sort={sort} onSort={onSort} alignEnd />
        </tr>
      </thead>
      <tbody>
        {virtual.virtualized ? (
          <VirtualSpacer height={virtual.topPad} colSpan={OBJECT_COLUMNS} />
        ) : null}
        {virtual.indexes.map((index) => {
          const item = rows[index];
          if (!item) return null;
          return (
            <ObjectRow
              key={item.itemId}
              item={item}
              selected={selection.has(item.itemId)}
              active={item.itemId === activeId}
              now={now}
              caption={caption(item)}
              rowAttrs={virtual.rowAttrs(index)}
              onToggleRow={onToggleRow}
              onActivate={onActivate}
            />
          );
        })}
        {virtual.virtualized ? (
          <VirtualSpacer height={virtual.bottomPad} colSpan={OBJECT_COLUMNS} />
        ) : null}
      </tbody>
    </TableFrame>
  );
}

export function VolumesTable(props: SortableDockerTableProps): ReactNode {
  return (
    <ObjectTable
      {...props}
      label="Volumes"
      selectAllLabel="Select all volumes"
      nameHeader="Volume"
      usedByHeader="Used by"
      activityHeader="Last write"
      caption={volumeCaption}
    />
  );
}

export function ImagesTable(props: SortableDockerTableProps): ReactNode {
  return (
    <ObjectTable
      {...props}
      label="Images"
      selectAllLabel="Select all images"
      nameHeader="Image"
      usedByHeader="Containers"
      activityHeader="Last used"
      caption={imageCaption}
    />
  );
}

function ContainerRow({
  item,
  selected,
  active,
  rowAttrs,
  onToggleRow,
  onActivate,
}: RowProps): ReactNode {
  return (
    <tr className={rowClass(selected, active)} {...rowAttrs}>
      <CheckCell item={item} selected={selected} onToggleRow={onToggleRow} />
      <NameCell
        item={item}
        active={active}
        caption={shortId(item.dockerId)}
        onActivate={onActivate}
      />
      <td className={styles.usedBy}>{item.meta.imageName ?? '—'}</td>
      <td>
        <div className={styles.stack}>
          <span>{stateLabel(item)}</span>
          {item.meta.status ? <span className={styles.caption}>{item.meta.status}</span> : null}
          <BlockedReason item={item} />
        </div>
      </td>
      <SizeCell item={item} />
    </tr>
  );
}

export function ContainersTable({
  rows,
  selection,
  activeId,
  sort,
  onSort,
  onToggleRow,
  onToggleAll,
  onActivate,
}: SortableDockerTableProps): ReactNode {
  const virtual = useDockerVirtualRows(rows);
  return (
    <TableFrame label="Containers" virtual={virtual}>
      <thead className={virtual.headClassName}>
        <tr aria-rowindex={headRowIndex(virtual)}>
          <SelectHeader
            label="Select all containers"
            rows={rows}
            selection={selection}
            onToggleAll={onToggleAll}
          />
          <SortableHeader columnKey="name" label="Container" sort={sort} onSort={onSort} />
          <th scope="col">Image</th>
          <SortableHeader columnKey="state" label="State" sort={sort} onSort={onSort} />
          <SortableHeader columnKey="size" label="Size" sort={sort} onSort={onSort} alignEnd />
        </tr>
      </thead>
      <tbody>
        {virtual.virtualized ? (
          <VirtualSpacer height={virtual.topPad} colSpan={CONTAINER_COLUMNS} />
        ) : null}
        {virtual.indexes.map((index) => {
          const item = rows[index];
          if (!item) return null;
          return (
            <ContainerRow
              key={item.itemId}
              item={item}
              selected={selection.has(item.itemId)}
              active={item.itemId === activeId}
              rowAttrs={virtual.rowAttrs(index)}
              onToggleRow={onToggleRow}
              onActivate={onActivate}
            />
          );
        })}
        {virtual.virtualized ? (
          <VirtualSpacer height={virtual.bottomPad} colSpan={CONTAINER_COLUMNS} />
        ) : null}
      </tbody>
    </TableFrame>
  );
}

const ACTION_COPY: Record<string, string> = {
  'builder-prune': 'Clears all unused build cache.',
  'image-prune':
    "Removes untagged images that no container uses. Docker's estimate can include tagged images.",
};

/** Build cache and dangling-image prune rows, each with Docker's "reclaimable now" figure. */
export function ActionsTable({
  rows,
  selection,
  activeId,
  onToggleRow,
  onToggleAll,
  onActivate,
}: DockerTableProps): ReactNode {
  return (
    <TableFrame label="Build cache and dangling images">
      <thead>
        <tr>
          <SelectHeader
            label="Select all prune actions"
            rows={rows}
            selection={selection}
            onToggleAll={onToggleAll}
          />
          <th scope="col">Action</th>
          <th scope="col">What it does</th>
          <th scope="col" className={styles.alignEnd}>
            Reclaimable now
          </th>
        </tr>
      </thead>
      <tbody>
        {rows.map((item) => {
          const selected = selection.has(item.itemId);
          const active = item.itemId === activeId;
          return (
            <tr key={item.itemId} className={rowClass(selected, active)}>
              <CheckCell item={item} selected={selected} onToggleRow={onToggleRow} />
              <NameCell
                item={item}
                active={active}
                caption={item.dockerId === 'image-prune' ? 'Docker estimate' : 'Docker prune'}
                onActivate={onActivate}
              />
              <td className={styles.usedBy}>
                <div className={styles.stack}>
                  <span>{ACTION_COPY[item.dockerId] ?? ''}</span>
                  <BlockedReason item={item} />
                </div>
              </td>
              <td className={styles.sizeCell}>
                {formatBytes(item.sizeBytes, { upTo: item.dockerId === 'image-prune' })}
              </td>
            </tr>
          );
        })}
      </tbody>
    </TableFrame>
  );
}
