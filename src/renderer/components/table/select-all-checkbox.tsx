import { useEffect, useRef, type ReactNode } from 'react';
import styles from './table.module.css';

export interface SelectAllCheckboxProps {
  /** Accessible name, e.g. "Select all worktrees". */
  label: string;
  /** Rows that can be selected (rows that cannot are the caller's to leave out). */
  selectableCount: number;
  /** How many of those rows are selected. */
  selectedCount: number;
  /** true: select every selectable row; false: clear them. */
  onToggle: (selectAll: boolean) => void;
}

/** Header checkbox: indeterminate while only some selectable rows are selected. */
export function SelectAllCheckbox({
  label,
  selectableCount,
  selectedCount,
  onToggle,
}: SelectAllCheckboxProps): ReactNode {
  const ref = useRef<HTMLInputElement>(null);
  const all = selectableCount > 0 && selectedCount >= selectableCount;
  const some = selectedCount > 0 && !all;

  useEffect(() => {
    if (ref.current) ref.current.indeterminate = some;
  }, [some]);

  return (
    <input
      ref={ref}
      type="checkbox"
      className={styles.selectAll}
      aria-label={label}
      checked={all}
      disabled={selectableCount === 0}
      onChange={() => {
        // An indeterminate click completes the selection, as native tri-state boxes do.
        onToggle(!all);
      }}
    />
  );
}
