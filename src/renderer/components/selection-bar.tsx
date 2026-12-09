import type { ReactNode } from 'react';
import { formatBytes } from '@lib/format/format';
import styles from './selection-bar.module.css';

export interface SelectionBarProps {
  /** Region name, e.g. "Worktree selection". */
  label?: string;
  count: number;
  totalBytes: number;
  onAdd: () => void;
  onClear: () => void;
}

/** Sticky bar shared by the worktree and Docker tables; renders nothing without a selection. */
export function SelectionBar({
  label = 'Selection',
  count,
  totalBytes,
  onAdd,
  onClear,
}: SelectionBarProps): ReactNode {
  if (count === 0) return null;
  return (
    <div role="region" aria-label={label} className={styles.bar}>
      <span className={styles.count}>{count} selected</span>
      <button type="button" className={styles.clear} onClick={onClear}>
        Clear selection
      </button>
      <button type="button" className={styles.add} onClick={onAdd}>
        {`Add ${count} to cleanup queue · ${formatBytes(totalBytes)}`}
      </button>
    </div>
  );
}
