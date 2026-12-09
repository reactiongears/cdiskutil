import { useMemo, useState, type ReactNode } from 'react';
import type { DockerItem, ItemId } from '@shared/contracts';
import { formatBytes } from '@lib/format/format';
import { cx } from '../../components/cx';
import { SelectionBar } from '../../components/selection-bar';
import { StatusMessage } from '../../components/status-message';
import { nextSort } from '../../components/table/sortable-header';
import { useClient } from '../../ipc/client';
import { useScanStore } from '../../state/scan-store';
import { useUiStore } from '../../state/ui-store';
import { DockerDetailPanel } from './docker-detail-panel';
import {
  DEFAULT_SORT,
  DOCKER_BANNERS,
  buildTiles,
  firstDirection,
  groupDockerItems,
  queueLabel,
  sizesUnavailable,
  sortDocker,
  totalBytes,
  type DockerSort,
} from './docker-format';
import { ActionsTable, ContainersTable, ImagesTable, VolumesTable } from './docker-tables';
import styles from './docker.module.css';

type SortedTable = 'volumes' | 'images' | 'containers';

const NO_ITEMS: readonly DockerItem[] = [];

export function DockerScreen(): ReactNode {
  const client = useClient();
  const result = useScanStore((state) => state.result);
  const scanStatus = useScanStore((state) => state.status);
  const selection = useUiStore((state) => state.selection.docker);
  const setSelection = useUiStore((state) => state.setSelection);
  const clearSelection = useUiStore((state) => state.clearSelection);
  const addToQueue = useUiStore((state) => state.addToQueue);

  const [sorts, setSorts] = useState<Record<SortedTable, DockerSort>>({
    volumes: DEFAULT_SORT,
    images: DEFAULT_SORT,
    containers: DEFAULT_SORT,
  });
  const [activeId, setActiveId] = useState<ItemId | null>(null);
  const [addedCount, setAddedCount] = useState<number | null>(null);

  const dockerState = result?.docker.state ?? null;
  const items = result?.dockerItems ?? NO_ITEMS;
  const groups = useMemo(() => groupDockerItems(items), [items]);
  const unavailable = useMemo(() => sizesUnavailable(groups), [groups]);
  const tiles = useMemo(() => buildTiles(groups, unavailable), [groups, unavailable]);
  const volumes = useMemo(() => sortDocker(groups.volumes, sorts.volumes), [groups, sorts.volumes]);
  const images = useMemo(() => sortDocker(groups.images, sorts.images), [groups, sorts.images]);
  const containers = useMemo(
    () => sortDocker(groups.containers, sorts.containers),
    [groups, sorts.containers],
  );

  const selected = useMemo(
    () => items.filter((item) => item.safety.removable && selection.has(item.itemId)),
    [items, selection],
  );
  const selectedBytes = selected.reduce((sum, item) => sum + (item.sizeBytes ?? 0), 0);

  const now = result?.scannedAt ?? 0;
  const effectiveActive = items.some((item) => item.itemId === activeId) ? activeId : null;

  const toggleRow = (itemId: ItemId): void => {
    const next = new Set(selection);
    if (!next.delete(itemId)) next.add(itemId);
    setSelection('docker', next);
    setAddedCount(null);
  };

  const toggleAll =
    (rows: readonly DockerItem[]) =>
    (selectAll: boolean): void => {
      const next = new Set(selection);
      for (const item of rows) {
        if (!item.safety.removable) continue;
        if (selectAll) next.add(item.itemId);
        else next.delete(item.itemId);
      }
      setSelection('docker', next);
      setAddedCount(null);
    };

  const sortHandler = (table: SortedTable) => (key: DockerSort['key']) => {
    setSorts((current) => ({
      ...current,
      [table]: nextSort(current[table], key, firstDirection(key)),
    }));
  };

  const addSelected = (): void => {
    addToQueue(
      selected.map((item) => ({
        itemId: item.itemId,
        label: queueLabel(item),
        sizeBytes: item.sizeBytes,
        override: false,
      })),
    );
    clearSelection('docker');
    setAddedCount(selected.length);
  };

  const rescan = (): void => {
    void client.scanStart({ force: true }).then((outcome) => {
      const scan = useScanStore.getState();
      if (!outcome.ok) scan.setError(outcome.error);
      else if (outcome.value.status !== 'cached') scan.setStarting();
    });
  };

  const shared = {
    selection,
    activeId: effectiveActive,
    onToggleRow: toggleRow,
    onActivate: setActiveId,
  };

  let body: ReactNode;
  if (!result) {
    body = (
      <p className={styles.muted} role="status">
        {scanStatus === 'running' ? 'Scanning Docker…' : 'No scan results yet.'}
      </p>
    );
  } else if (result.docker.state !== 'ok') {
    const copy = DOCKER_BANNERS[result.docker.state];
    body = (
      <StatusMessage
        variant="banner"
        tone="warn"
        title={copy.title}
        description={copy.description}
        action={{ label: 'Rescan', onClick: rescan, primary: true }}
      />
    );
  } else if (items.length === 0) {
    body = (
      <StatusMessage
        variant="empty"
        title="Nothing in Docker yet"
        description="No images, containers, volumes or build cache were found."
        action={{ label: 'Rescan', onClick: rescan, primary: true }}
      />
    );
  } else {
    body = (
      <>
        {unavailable ? (
          <StatusMessage
            variant="banner"
            tone="warn"
            title="Sizes are unavailable"
            description="Docker couldn't report sizes this time (docker system df failed). The lists below are still current."
            action={{ label: 'Rescan', onClick: rescan }}
          />
        ) : null}

        <ul className={styles.tiles} aria-label="Docker summary">
          {tiles.map((tile) => (
            <li key={tile.id} className={styles.tile}>
              <span className={styles.tileLabel}>{tile.label}</span>
              <span className={styles.tileValue}>{tile.value}</span>
              <span
                className={cx(
                  styles.tileDetail,
                  tile.tone === 'database' && styles.tileDetail_database,
                )}
              >
                {tile.detail}
              </span>
            </li>
          ))}
        </ul>

        {groups.actions.length > 0 ? (
          <section className={styles.section} aria-labelledby="dk-actions-title">
            <h2 id="dk-actions-title" className={styles.sectionHeading}>
              Build cache and dangling images
            </h2>
            <ActionsTable
              rows={groups.actions}
              {...shared}
              onToggleAll={toggleAll(groups.actions)}
            />
          </section>
        ) : null}

        <section className={styles.section} aria-labelledby="dk-volumes-title">
          <h2 id="dk-volumes-title" className={styles.sectionHeading}>
            Volumes and local databases
          </h2>
          {volumes.length === 0 ? (
            <p className={styles.muted}>No volumes.</p>
          ) : (
            <VolumesTable
              rows={volumes}
              {...shared}
              sort={sorts.volumes}
              now={now}
              onSort={sortHandler('volumes')}
              onToggleAll={toggleAll(volumes)}
            />
          )}
        </section>

        <section className={styles.section} aria-labelledby="dk-images-title">
          <h2 id="dk-images-title" className={styles.sectionHeading}>
            Images
          </h2>
          {images.length === 0 ? (
            <p className={styles.muted}>No images.</p>
          ) : (
            <ImagesTable
              rows={images}
              {...shared}
              sort={sorts.images}
              now={now}
              onSort={sortHandler('images')}
              onToggleAll={toggleAll(images)}
            />
          )}
        </section>

        <section className={styles.section} aria-labelledby="dk-containers-title">
          <h2 id="dk-containers-title" className={styles.sectionHeading}>
            Containers
          </h2>
          {containers.length === 0 ? (
            <p className={styles.muted}>No containers.</p>
          ) : (
            <ContainersTable
              rows={containers}
              {...shared}
              sort={sorts.containers}
              now={now}
              onSort={sortHandler('containers')}
              onToggleAll={toggleAll(containers)}
            />
          )}
        </section>

        <SelectionBar
          label="Docker selection"
          count={selected.length}
          totalBytes={selectedBytes}
          onAdd={addSelected}
          onClear={() => {
            clearSelection('docker');
          }}
        />
        {addedCount !== null ? (
          <p className={styles.status} role="status">
            {`Added ${addedCount} ${addedCount === 1 ? 'item' : 'items'} to the cleanup queue.`}
          </p>
        ) : null}
      </>
    );
  }

  const showPanel = dockerState === 'ok' && items.length > 0;
  const vmDiskBytes = dockerState === 'ok' ? (result?.docker.vmDiskBytes ?? null) : null;

  return (
    <section className={styles.screen} aria-labelledby="screen-title">
      <div className={styles.head}>
        <h1 id="screen-title" className={styles.title}>
          {dockerState === 'ok' && !unavailable
            ? `Docker · ${formatBytes(totalBytes(groups))}`
            : 'Docker'}
        </h1>
        <p className={styles.hint}>
          Sizes come from Docker, and image sizes can overlap where layers are shared.
        </p>
        {vmDiskBytes !== null ? (
          <p className={styles.vmLine}>
            {`VM disk (Docker.raw): ${formatBytes(vmDiskBytes)}. Docker reclaims space inside its VM; macOS gets it back after Docker Desktop compacts its disk.`}
          </p>
        ) : null}
      </div>
      <div className={styles.layout}>
        <div className={styles.listColumn}>{body}</div>
        {showPanel ? (
          <DockerDetailPanel
            itemId={effectiveActive}
            scannedAt={result?.scannedAt ?? null}
            now={now}
          />
        ) : null}
      </div>
    </section>
  );
}
