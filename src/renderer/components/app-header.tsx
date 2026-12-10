import { useEffect, useState, type ReactNode } from 'react';
import { formatBytes, freshness } from '@lib/format/format';
import { scanPercent, scanPhaseLabel } from '@lib/format/scan-progress';
import { useClient } from '../ipc/client';
import { useScanStore } from '../state/scan-store';
import { useUiStore, type Route } from '../state/ui-store';
import { NAV_ITEMS } from './sidebar';
import { ScanProgressBar } from './scan-progress-bar';
import { cx } from './cx';
import styles from './app-header.module.css';

/** A scan is fresh for 24 h (spec 3.4); at expiry the header says so, it never rescans by itself. */
export const SCAN_TTL_MS = 24 * 60 * 60 * 1000;
export const FRESHNESS_TICK_MS = 60_000;

function sectionLabel(route: Route): string {
  return NAV_ITEMS.find((item) => item.route === route)?.label ?? '';
}

/** Current time, refreshed every minute so the freshness line stays honest. */
function useNow(intervalMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => {
      setNow(Date.now());
    }, intervalMs);
    return () => {
      clearInterval(timer);
    };
  }, [intervalMs]);
  return now;
}

/**
 * Stands in for the freshness line while a scan runs: a spinner, the phase with the counts that
 * are known so far, and a thin bar along the header's bottom edge. Reads the progress itself,
 * so the rest of the header does not re-render on every update.
 */
function ScanActivity(): ReactNode {
  const progress = useScanStore((state) => state.progress);
  const percent = scanPercent(progress);

  const details: string[] = [];
  if (progress !== null) {
    const total = progress.total ?? 0;
    if (total > 0) details.push(`${progress.done ?? 0} of ${total}`);
    if (progress.bytes > 0) details.push(formatBytes(progress.bytes));
    details.push(`${percent}%`);
  }

  return (
    <>
      <div className={styles.freshness}>
        <span className={styles.spinner} aria-hidden="true" />
        <span className={styles.scanText}>
          {/* Only the phase is announced: the counts change up to ten times a second. */}
          <span role="status" aria-live="polite" className={styles.phase}>
            {progress === null ? 'Starting scan…' : scanPhaseLabel(progress.phase)}
          </span>
          {details.length > 0 ? ` · ${details.join(' · ')}` : null}
        </span>
      </div>
      <ScanProgressBar percent={percent} />
    </>
  );
}

/** Stops the running scan; what it found so far stays on screen. */
function CancelScanButton(): ReactNode {
  const client = useClient();
  const [cancelling, setCancelling] = useState(false);
  return (
    <button
      type="button"
      className={styles.rescan}
      disabled={cancelling}
      onClick={() => {
        setCancelling(true);
        void client.scanCancel();
      }}
    >
      {cancelling ? 'Cancelling…' : 'Cancel scan'}
    </button>
  );
}

export function AppHeader(): ReactNode {
  const client = useClient();
  const route = useUiStore((state) => state.route);
  const scannedAt = useScanStore((state) => state.scannedAt);
  const status = useScanStore((state) => state.status);
  const now = useNow(FRESHNESS_TICK_MS);
  const scanning = status === 'running';

  const fresh = scannedAt === null ? null : freshness(scannedAt, now, SCAN_TTL_MS);
  const freshnessText =
    fresh === null
      ? 'Not scanned yet'
      : fresh.expired
        ? fresh.ageText
        : `${fresh.ageText} · ${fresh.remainingText}`;

  const rescan = (): void => {
    void client.scanStart({ force: true }).then((outcome) => {
      const scan = useScanStore.getState();
      if (!outcome.ok) scan.setError(outcome.error);
      else if (outcome.value.status !== 'cached') scan.setStarting();
    });
  };

  return (
    <header className={styles.header}>
      <div className={styles.brand}>
        <svg
          width="18"
          height="18"
          viewBox="0 0 24 24"
          fill="none"
          stroke="#5fd39c"
          strokeWidth="2"
          aria-hidden="true"
        >
          <circle cx="12" cy="12" r="9" />
          <path d="M12 3v9l6.5 6.5" />
        </svg>
        cdiskutil
      </div>
      <div className={styles.section}>{sectionLabel(route)}</div>
      <div className={styles.spacer} />
      {scanning ? (
        <ScanActivity />
      ) : (
        <div className={styles.freshness}>
          <span
            className={cx(
              styles.dot,
              fresh === null && styles.dotIdle,
              fresh?.expired === true && styles.dotStale,
            )}
          />
          <span>{freshnessText}</span>
          {fresh?.expired === true ? (
            <span className={styles.badge}>Out of date — Rescan</span>
          ) : null}
        </div>
      )}
      {scanning ? (
        <CancelScanButton />
      ) : (
        <button type="button" className={styles.rescan} onClick={rescan}>
          Rescan
        </button>
      )}
    </header>
  );
}
