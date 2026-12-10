import { useState, type ReactNode } from 'react';
import { useScanStore } from '../state/scan-store';
import { StatusMessage } from './status-message';
import styles from './scan-progress-overlay.module.css';

export const CANCELLED_NOTICE = 'Scan cancelled — showing partial results';

function CancelledBanner(): ReactNode {
  const [dismissed, setDismissed] = useState(false);
  if (dismissed) return null;
  return (
    <div className={styles.cancelled}>
      <StatusMessage
        variant="banner"
        tone="warn"
        title={CANCELLED_NOTICE}
        onDismiss={() => {
          setDismissed(true);
        }}
      />
    </div>
  );
}

/**
 * A cancelled scan (final result with error CANCELLED) leaves its partial results and says so.
 * Progress for a running scan lives in the header and on the overview, not here.
 */
export function ScanProgressOverlay(): ReactNode {
  const status = useScanStore((state) => state.status);
  const cancelled = useScanStore((state) => state.lastError?.code === 'CANCELLED');
  if (status === 'failed' && cancelled) return <CancelledBanner />;
  return null;
}
