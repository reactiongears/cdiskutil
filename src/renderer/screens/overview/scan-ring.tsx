import type { ReactNode } from 'react';
import { cx } from '../../components/cx';
import { useCssVar } from '../../hooks/use-css-var';
import styles from './scan-ring.module.css';

/**
 * A ring that fills clockwise from the top as `percent` rises, with its figure in the middle and a
 * soft highlight turning around it while the scan runs. With no percent (the scan has only just
 * been requested) it is the turning arc alone. The figure is the readable value, so the ring
 * itself is decorative.
 */
export function ScanRing({ percent }: { percent: number | null }): ReactNode {
  const arc = useCssVar<SVGCircleElement>('--scan-percent', String(percent ?? 0));
  return (
    <div className={cx(styles.dial, percent === null && styles.indeterminate)}>
      <svg className={styles.ring} viewBox="0 0 120 120" aria-hidden="true">
        <circle className={styles.track} cx="60" cy="60" r="52" />
        {percent === null ? null : (
          <circle
            ref={arc}
            className={styles.arc}
            cx="60"
            cy="60"
            r="52"
            pathLength="100"
            transform="rotate(-90 60 60)"
          />
        )}
        <circle className={styles.sweep} cx="60" cy="60" r="52" pathLength="100" />
      </svg>
      {percent === null ? null : <span className={styles.figure}>{percent}%</span>}
    </div>
  );
}
