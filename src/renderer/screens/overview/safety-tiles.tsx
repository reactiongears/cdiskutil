import { useMemo, type ReactNode } from 'react';
import type { ScanResult } from '@shared/contracts';
import { formatBytes } from '@lib/format/format';
import { summarizeTiles, type TileBucket } from '@lib/safety/display';
import { cx } from '../../components/cx';
import styles from './overview.module.css';

interface TileSpec {
  bucket: TileBucket;
  label: string;
  note: string;
  className: string | undefined;
}

const TILES: readonly TileSpec[] = [
  {
    bucket: 'safe',
    label: 'Safe to remove now',
    note: 'Merged worktrees and Docker items nothing uses',
    className: styles.tileSafe,
  },
  {
    bucket: 'review',
    label: 'Worth a look',
    note: 'Stale branches and old items',
    className: styles.tileReview,
  },
  {
    bucket: 'unsaved',
    label: 'Has unsaved work',
    note: 'Uncommitted or unpushed changes',
    className: styles.tileUnsaved,
  },
  {
    bucket: 'keep',
    label: 'Keep',
    note: 'Primary checkouts, items in use and database data',
    className: styles.tileKeep,
  },
];

/** The four safety totals, straight from summarizeTiles so they match every other screen. */
export function SafetyTiles({ result }: { result: ScanResult }): ReactNode {
  const totals = useMemo(() => summarizeTiles(result), [result]);
  return (
    <div className={styles.tiles}>
      {TILES.map((tile) => (
        <div
          key={tile.bucket}
          role="group"
          aria-label={tile.label}
          className={cx(styles.tile, tile.className)}
        >
          <div className={styles.tileLabel}>{tile.label}</div>
          <div className={styles.tileValue}>{formatBytes(totals[tile.bucket])}</div>
          <div className={styles.tileNote}>{tile.note}</div>
        </div>
      ))}
    </div>
  );
}
