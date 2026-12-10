import type { ReactNode } from 'react';
import { useCssVar } from '../hooks/use-css-var';
import styles from './scan-progress-bar.module.css';

/**
 * A 2 px determinate bar along the bottom edge of its positioned parent. The width is a CSS
 * variable, so the stylesheet can ease it between the (throttled) progress updates.
 */
export function ScanProgressBar({ percent }: { percent: number }): ReactNode {
  const fill = useCssVar<HTMLDivElement>('--scan-percent', String(percent));
  return (
    <div
      className={styles.track}
      role="progressbar"
      aria-label="Scan progress"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={percent}
    >
      <div ref={fill} className={styles.fill} />
    </div>
  );
}
