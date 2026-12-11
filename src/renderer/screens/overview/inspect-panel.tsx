import { useDeferredValue, useMemo, type ReactNode } from 'react';
import type { ScanResult } from '@shared/contracts';
import { formatBytes } from '@lib/format/format';
import { tileBucket, type TileBucket } from '@lib/safety/display';
import { buildHierarchy, ROOT_ID } from '@lib/sunburst/build-hierarchy';
import {
  layoutSunburst,
  SMALL_NAME,
  summarizeNode,
  type ChildSummary,
} from '@lib/sunburst/layout-sunburst';
import { cx } from '../../components/cx';
import { useUiStore } from '../../state/ui-store';
import { Legend, Swatch, VerdictBadge, type LegendModel } from './legend';
import styles from './overview.module.css';

/** Rows listed before the rest are summed up, so a node with hundreds of children stays usable. */
export const INSPECT_ROW_LIMIT = 40;

function bucketsOf(result: ScanResult): Map<string, TileBucket> {
  const out = new Map<string, TileBucket>();
  for (const item of [...result.worktrees, ...result.dockerItems]) {
    out.set(item.itemId, tileBucket(item.safety.tile));
  }
  return out;
}

interface RowProps {
  child: ChildSummary;
  color: string | null;
  bucket: TileBucket | undefined;
  onZoom: (id: string) => void;
}

function InspectRow({ child, color, bucket, onZoom }: RowProps): ReactNode {
  const content = (
    <>
      <Swatch color={color} />
      <span className={styles.name}>{child.name}</span>
      {bucket === undefined ? null : <VerdictBadge verdict={bucket} />}
      <span className={styles.size}>{formatBytes(child.sizeBytes)}</span>
    </>
  );
  return (
    <li className={styles.inspectItem}>
      {child.hasChildren ? (
        <button
          type="button"
          className={styles.inspectRow}
          aria-label={`${child.name}, ${formatBytes(child.sizeBytes)}. Zoom in`}
          onClick={() => {
            onZoom(child.id);
          }}
        >
          {content}
        </button>
      ) : (
        <div className={styles.inspectRow}>{content}</div>
      )}
    </li>
  );
}

/**
 * The panel beside the chart while a segment is inspected (hovered or keyboard-focused), or
 * while zoomed in: a header for the segment and the list of what is inside it. A row zooms into
 * that child unless it is a leaf. Swatch colours come from a layout at the current zoom focus,
 * so they match the chart; children the chart does not draw borrow their parent's colour.
 */
export function InspectPanel({ result }: { result: ScanResult }): ReactNode {
  const zoomRootId = useUiStore((state) => state.zoomRootId);
  const context = useUiStore((state) => state.zoomContextId);
  const inspectId = useUiStore((state) => state.inspectId);
  const setZoomRootId = useUiStore((state) => state.setZoomRootId);
  const deferred = useDeferredValue(result);

  const focusId = zoomRootId ?? ROOT_ID;
  const contextId = context ?? undefined;
  const hierarchy = useMemo(() => buildHierarchy(deferred), [deferred]);
  const buckets = useMemo(() => bucketsOf(deferred), [deferred]);
  const fills = useMemo(() => {
    const arcs = hierarchy.sizeBytes > 0 ? layoutSunburst(hierarchy, focusId, { contextId }) : [];
    return new Map(arcs.map((arc) => [arc.id, arc.fill] as const));
  }, [hierarchy, focusId, contextId]);

  const summary =
    summarizeNode(hierarchy, inspectId ?? focusId, focusId, contextId) ??
    summarizeNode(hierarchy, focusId, focusId, contextId);
  if (summary === null) return null;

  const parentFill = fills.get(summary.id) ?? null;
  const colorOf = (id: string): string | null => fills.get(id) ?? parentFill;
  const shown = summary.children.slice(0, INSPECT_ROW_LIMIT);
  const hidden = summary.children.slice(INSPECT_ROW_LIMIT);
  const hiddenBytes = hidden.reduce((total, child) => total + child.sizeBytes, 0);
  const headBucket = summary.itemId === undefined ? undefined : buckets.get(summary.itemId);
  const smaller = summary.smaller;
  const zoom = (id: string): void => {
    setZoomRootId(id, focusId);
  };

  return (
    <section className={styles.legend} aria-label="Details">
      <div className={styles.groupHead}>
        <Swatch color={parentFill} large />
        <span className={styles.name}>{summary.name}</span>
        {headBucket === undefined ? null : <VerdictBadge verdict={headBucket} />}
        <span className={styles.size}>{formatBytes(summary.sizeBytes)}</span>
      </div>
      {summary.children.length === 0 && smaller === null ? (
        <p className={styles.hint}>Nothing smaller inside this one.</p>
      ) : (
        <ul className={styles.inspectRows}>
          {shown.map((child) => (
            <InspectRow
              key={child.id}
              child={child}
              color={colorOf(child.id)}
              bucket={child.itemId === undefined ? undefined : buckets.get(child.itemId)}
              onZoom={zoom}
            />
          ))}
          {hidden.length > 0 ? (
            <li className={styles.inspectMuted}>
              <span>{`${hidden.length} more`}</span>
              <span className={styles.size}>{formatBytes(hiddenBytes)}</span>
            </li>
          ) : null}
          {smaller === null ? null : (
            <li className={styles.inspectItem}>
              <button
                type="button"
                className={cx(styles.inspectRow, styles.inspectMutedRow)}
                aria-label={`${SMALL_NAME}, ${formatBytes(smaller.sizeBytes)}. Zoom in`}
                onClick={() => {
                  zoom(smaller.id);
                }}
              >
                <span className={styles.name}>{SMALL_NAME}</span>
                <span className={styles.detail}>{smaller.count}</span>
                <span className={styles.size}>{formatBytes(smaller.sizeBytes)}</span>
              </button>
            </li>
          )}
        </ul>
      )}
    </section>
  );
}

/**
 * What sits beside the chart: the grouped legend at the root with nothing inspected, otherwise
 * the details of the inspected segment (or of the zoom focus).
 */
export function OverviewDetails({
  result,
  legend,
}: {
  result: ScanResult;
  legend: LegendModel;
}): ReactNode {
  const zoomRootId = useUiStore((state) => state.zoomRootId);
  const inspectId = useUiStore((state) => state.inspectId);
  const atRoot = zoomRootId === null && (inspectId === null || inspectId === ROOT_ID);
  return atRoot ? <Legend model={legend} /> : <InspectPanel result={result} />;
}
