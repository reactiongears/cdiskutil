import { useEffect, useState, type ReactNode } from 'react';
import { freshness } from '@lib/format/format';
import { useClient } from '../ipc/client';
import { useScanStore } from '../state/scan-store';
import { useUiStore, type Route } from '../state/ui-store';
import { NAV_ITEMS } from './sidebar';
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
      <button type="button" className={styles.rescan} disabled={scanning} onClick={rescan}>
        {scanning ? 'Scanning…' : 'Rescan'}
      </button>
    </header>
  );
}
