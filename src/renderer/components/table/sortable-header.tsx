import type { ReactNode } from 'react';
import { cx } from '../cx';
import styles from './table.module.css';

export type SortDirection = 'ascending' | 'descending';

export interface SortState<K extends string = string> {
  key: K;
  direction: SortDirection;
}

/**
 * Next sort after a header click: the same column flips direction, a new column starts at
 * `firstDirection`.
 */
export function nextSort<K extends string>(
  current: SortState<K> | null,
  key: K,
  firstDirection: SortDirection = 'ascending',
): SortState<K> {
  if (current?.key === key) {
    return { key, direction: current.direction === 'ascending' ? 'descending' : 'ascending' };
  }
  return { key, direction: firstDirection };
}

export interface SortableHeaderProps<K extends string> {
  columnKey: K;
  label: string;
  sort: SortState<K> | null;
  onSort: (key: K) => void;
  /** Right-aligns the label, for numeric columns. */
  alignEnd?: boolean;
  className?: string;
}

const ARROW: Record<SortDirection | 'none', string> = {
  ascending: '▲',
  descending: '▼',
  none: '',
};

/** A column header whose button sorts the table; `aria-sort` mirrors the current sort. */
export function SortableHeader<K extends string>({
  columnKey,
  label,
  sort,
  onSort,
  alignEnd = false,
  className,
}: SortableHeaderProps<K>): ReactNode {
  const direction = sort?.key === columnKey ? sort.direction : 'none';
  return (
    <th scope="col" aria-sort={direction} className={className}>
      <button
        type="button"
        className={cx(
          styles.sortButton,
          alignEnd && styles.alignEnd,
          direction !== 'none' && styles.sorted,
        )}
        onClick={() => {
          onSort(columnKey);
        }}
      >
        {label}
        <span className={styles.arrow} aria-hidden="true">
          {ARROW[direction]}
        </span>
      </button>
    </th>
  );
}
