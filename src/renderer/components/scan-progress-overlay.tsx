import { useState, type ReactNode } from 'react';
import { formatBytes, middleEllipsis } from '@lib/format/format';
import type { ScanPhase } from '@shared/contracts';
import { useClient } from '../ipc/client';
import { useScanStore } from '../state/scan-store';
import { useUiStore } from '../state/ui-store';
import { StatusMessage } from './status-message';
import styles from './scan-progress-overlay.module.css';

/** Longest path shown before the middle is elided; the full path is in the title attribute. */
export const OVERLAY_PATH_MAX_CHARS = 64;
export const CANCELLED_NOTICE = 'Scan cancelled — showing partial results';

export const PHASE_LABELS: Record<ScanPhase, string> = {
  discover: 'Finding repositories',
  git: 'Reading git state',
  size: 'Measuring sizes',
  docker: 'Checking Docker',
  failed: 'Scan failed',
};

function RunningOverlay(): ReactNode {
  const client = useClient();
  const progress = useScanStore((state) => state.progress);
  const [cancelling, setCancelling] = useState(false);
  const background = useUiStore((state) => state.scanBackground);
  const setBackground = useUiStore((state) => state.setScanBackground);
  if (background) return null;

  const phaseLabel = progress ? PHASE_LABELS[progress.phase] : 'Starting scan';
  const path = progress?.currentPath ?? null;

  return (
    <section className={styles.overlay} aria-label="Scan progress">
      <div className={styles.heading}>
        <h2 className={styles.title}>Scanning</h2>
        {/* Only the phase lives in the live region: counts and path change many times a second. */}
        <div role="status" aria-live="polite" className={styles.phase}>
          {phaseLabel}
        </div>
      </div>
      <dl className={styles.counts}>
        <div className={styles.count}>
          <dt>Repos</dt>
          <dd>{progress?.repos ?? 0}</dd>
        </div>
        <div className={styles.count}>
          <dt>Worktrees</dt>
          <dd>{progress?.worktrees ?? 0}</dd>
        </div>
        <div className={styles.count}>
          <dt>Measured</dt>
          <dd>{formatBytes(progress?.bytes ?? 0)}</dd>
        </div>
      </dl>
      <div className={styles.path} title={path ?? undefined}>
        {path === null ? '' : middleEllipsis(path, OVERLAY_PATH_MAX_CHARS)}
      </div>
      <div className={styles.actions}>
        <button
          type="button"
          className={`${styles.button} ${styles.ghost}`}
          onClick={() => {
            setBackground(true);
          }}
        >
          Continue in background
        </button>
        <button
          type="button"
          className={styles.button}
          disabled={cancelling}
          onClick={() => {
            setCancelling(true);
            void client.scanCancel();
          }}
        >
          {cancelling ? 'Cancelling…' : 'Cancel'}
        </button>
      </div>
    </section>
  );
}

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
 * Progress for a running scan, floating over whatever data is already on screen. A cancelled
 * scan (final result with error CANCELLED) leaves its partial results and says so.
 */
export function ScanProgressOverlay(): ReactNode {
  const status = useScanStore((state) => state.status);
  const cancelled = useScanStore((state) => state.lastError?.code === 'CANCELLED');
  if (status === 'running') return <RunningOverlay />;
  if (status === 'failed' && cancelled) return <CancelledBanner />;
  return null;
}
