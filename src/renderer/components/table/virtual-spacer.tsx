import { useLayoutEffect, useRef, type ReactNode } from 'react';
import styles from './virtual-rows.module.css';

/** A hidden row that holds the place of the rows that are not rendered. */
export function VirtualSpacer({ height, colSpan }: { height: number; colSpan: number }): ReactNode {
  const ref = useRef<HTMLTableCellElement>(null);
  // CSP forbids style attributes; CSSOM writes are allowed.
  useLayoutEffect(() => {
    ref.current?.style.setProperty('--virtual-spacer-height', `${height}px`);
  }, [height]);
  if (height <= 0) return null;
  return (
    <tr aria-hidden="true" className={styles.spacerRow}>
      <td ref={ref} colSpan={colSpan} className={styles.spacerCell} />
    </tr>
  );
}
