import { useMemo, useState, type ReactNode } from 'react';
import type { ScanResult } from '@shared/contracts';
import { formatBytes } from '@lib/format/format';
import { cx } from '../../components/cx';
import { SizeTreeTable } from '../../components/sunburst/size-tree-table';
import { Sunburst } from '../../components/sunburst/sunburst';
import { useScanStore } from '../../state/scan-store';
import { useSettingsStore } from '../../state/settings-store';
import layout from '../../styles/layout.module.css';
import { OverviewDetails } from './inspect-panel';
import { buildLegend } from './legend';
import {
  NeverScannedState,
  NoReposState,
  PermissionDeniedBanner,
  ScanFailedState,
  ScanningState,
} from './overview-states';
import { SafetyTiles } from './safety-tiles';
import { ZoomBreadcrumb } from './zoom-breadcrumb';
import styles from './overview.module.css';

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

type ViewMode = 'chart' | 'list';

const VIEW_MODES: readonly { mode: ViewMode; label: string }[] = [
  { mode: 'chart', label: 'Chart' },
  { mode: 'list', label: 'List' },
];

/** Chart/List switch. The list is the same hierarchy as an accessible tree table. */
function ViewToggle({
  mode,
  onChange,
}: {
  mode: ViewMode;
  onChange: (mode: ViewMode) => void;
}): ReactNode {
  return (
    <div role="group" aria-label="Disk usage view" className={styles.viewToggle}>
      {VIEW_MODES.map((option) => (
        <button
          key={option.mode}
          type="button"
          aria-pressed={mode === option.mode}
          className={cx(styles.viewButton, mode === option.mode && styles.viewButtonOn)}
          onClick={() => {
            onChange(option.mode);
          }}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

function OverviewContent({ result }: { result: ScanResult }): ReactNode {
  const [mode, setMode] = useState<ViewMode>('chart');
  const legend = useMemo(() => buildLegend(result), [result]);
  const repoCount = new Set(result.worktrees.map((item) => item.repo)).size;
  const parts = [
    `${formatBytes(legend.worktreeBytes)} in ${plural(result.worktrees.length, 'git worktree', 'git worktrees')} across ${plural(repoCount, 'repo', 'repos')}`,
  ];
  if (legend.dockerBytes > 0) {
    parts.push(`${formatBytes(legend.dockerBytes)} in Docker images, cache and volumes`);
  }

  return (
    <>
      <div className={styles.headline}>
        <h1 id="screen-title" className={layout.screenTitle}>
          {formatBytes(legend.totalBytes)} of Claude clutter
        </h1>
        <p className={styles.subline}>{parts.join(' · ')}</p>
      </div>
      <div className={styles.toolbar}>
        <ViewToggle mode={mode} onChange={setMode} />
        {mode === 'chart' ? <ZoomBreadcrumb result={result} /> : null}
      </div>
      {mode === 'chart' ? (
        <div className={styles.visual}>
          <div className={styles.chart}>
            <Sunburst />
          </div>
          <OverviewDetails result={result} legend={legend} />
        </div>
      ) : (
        <div className={styles.listView}>
          <SizeTreeTable result={result} />
        </div>
      )}
      <SafetyTiles result={result} />
    </>
  );
}

function Plain({ children }: { children: ReactNode }): ReactNode {
  return (
    <>
      <h1 id="screen-title" className={layout.screenTitle}>
        Overview
      </h1>
      {children}
    </>
  );
}

export function OverviewScreen(): ReactNode {
  const result = useScanStore((state) => state.result);
  const status = useScanStore((state) => state.status);
  const lastError = useScanStore((state) => state.lastError);
  const currentLoaded = useScanStore((state) => state.currentLoaded);
  const hasRoots = useSettingsStore((state) => state.devRoots.length + state.addedPaths.length > 0);

  const hasItems = result !== null && result.worktrees.length + result.dockerItems.length > 0;
  const denied = result?.deniedPaths ?? [];

  let body: ReactNode;
  if (hasItems) {
    body = <OverviewContent result={result} />;
  } else if (status === 'failed' && lastError) {
    body = (
      <Plain>
        <ScanFailedState error={lastError} />
      </Plain>
    );
  } else if (result === null) {
    body = (
      <Plain>
        {status === 'running' || !currentLoaded ? <ScanningState /> : <NeverScannedState />}
      </Plain>
    );
  } else if (!result.final) {
    body = (
      <Plain>
        <ScanningState />
      </Plain>
    );
  } else {
    body = (
      <Plain>
        <NoReposState hasRoots={hasRoots} />
      </Plain>
    );
  }

  return (
    <section className={styles.page} aria-labelledby="screen-title">
      {denied.length > 0 ? <PermissionDeniedBanner paths={denied} /> : null}
      {body}
    </section>
  );
}
