import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { ScanResult } from '@shared/contracts';
import { buildHierarchy, ROOT_ID, type HierarchyNode } from '@lib/sunburst/build-hierarchy';
import { SMALL_NAME, SMALL_SUFFIX } from '@lib/sunburst/layout-sunburst';
import { cx } from '../../components/cx';
import { useUiStore } from '../../state/ui-store';
import styles from './overview.module.css';

/** Guard for the ancestor walk. */
const MAX_PATH_DEPTH = 64;

export interface Crumb {
  id: string;
  name: string;
}

interface Index {
  names: Map<string, string>;
  parents: Map<string, string | null>;
}

function indexHierarchy(root: HierarchyNode): Index {
  const names = new Map<string, string>();
  const parents = new Map<string, string | null>();
  const visit = (node: HierarchyNode, parentId: string | null): void => {
    names.set(node.id, node.name);
    parents.set(node.id, parentId);
    for (const child of node.children ?? []) visit(child, node.id);
  };
  visit(root, null);
  return { names, parents };
}

/**
 * Crumbs from the root down to `id`. A merged "<parent>/~small" id ends in "smaller objects…".
 * An id that is no longer in the hierarchy (e.g. after a rescan) gives just the root.
 */
export function crumbsTo(index: Index, id: string): Crumb[] {
  let cursor: string | null = id;
  const out: Crumb[] = [];
  if (!index.names.has(id) && id.endsWith(SMALL_SUFFIX)) {
    out.push({ id, name: SMALL_NAME });
    cursor = id.slice(0, -SMALL_SUFFIX.length);
  }
  while (cursor !== null && out.length < MAX_PATH_DEPTH) {
    const name = index.names.get(cursor);
    if (name === undefined) break;
    out.unshift({ id: cursor, name });
    cursor = index.parents.get(cursor) ?? null;
  }
  if (out[0]?.id !== ROOT_ID) {
    const rootName = index.names.get(ROOT_ID) ?? 'Disk usage';
    return [{ id: ROOT_ID, name: rootName }];
  }
  return out;
}

function Chevron({ back }: { back: boolean }): ReactNode {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.25"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={back ? 'M15 6l-6 6 6 6' : 'M9 6l6 6-6 6'} />
    </svg>
  );
}

/**
 * Where the chart is zoomed, DaisyDisk style: Back and Forward buttons, then the path from the
 * root to the current focus. Clicking a crumb zooms to it; Back goes up one level; Forward goes
 * one level back down toward the deepest place visited on the current path.
 */
export function ZoomBreadcrumb({ result }: { result: ScanResult }): ReactNode {
  const zoomRootId = useUiStore((state) => state.zoomRootId);
  const setZoomRootId = useUiStore((state) => state.setZoomRootId);
  const index = useMemo(() => indexHierarchy(buildHierarchy(result)), [result]);
  const focusId = zoomRootId ?? ROOT_ID;
  const crumbs = useMemo(() => crumbsTo(index, focusId), [index, focusId]);

  // The deepest place visited whose path still runs through the current focus.
  const [trail, setTrail] = useState<string>(focusId);
  const lastFocus = useRef(focusId);
  useEffect(() => {
    if (lastFocus.current === focusId) return;
    lastFocus.current = focusId;
    setTrail((previous) =>
      crumbsTo(index, previous).some((crumb) => crumb.id === focusId) ? previous : focusId,
    );
  }, [focusId, index]);

  const trailCrumbs = crumbsTo(index, trail);
  const at = trailCrumbs.findIndex((crumb) => crumb.id === focusId);
  const forwardId = at >= 0 ? (trailCrumbs[at + 1]?.id ?? null) : null;
  const backId = crumbs.length > 1 ? (crumbs[crumbs.length - 2]?.id ?? null) : null;

  const go = (id: string): void => {
    setZoomRootId(id === ROOT_ID ? null : id, focusId);
  };

  return (
    <nav className={styles.crumbBar} aria-label="Chart location">
      <div className={styles.crumbNav}>
        <button
          type="button"
          className={styles.crumbArrow}
          aria-label="Back"
          title="Up one level"
          disabled={backId === null}
          onClick={() => {
            if (backId !== null) go(backId);
          }}
        >
          <Chevron back />
        </button>
        <button
          type="button"
          className={styles.crumbArrow}
          aria-label="Forward"
          title="Back down a level"
          disabled={forwardId === null}
          onClick={() => {
            if (forwardId !== null) go(forwardId);
          }}
        >
          <Chevron back={false} />
        </button>
      </div>
      <ol className={styles.crumbs}>
        {crumbs.map((crumb, i) => {
          const current = i === crumbs.length - 1;
          return (
            <li
              key={crumb.id}
              className={cx(styles.crumb, i === 0 && styles.crumbFirst, current && styles.crumbOn)}
            >
              {current ? (
                <span className={styles.crumbLabel} aria-current="location" title={crumb.name}>
                  {crumb.name}
                </span>
              ) : (
                <button
                  type="button"
                  className={styles.crumbLabel}
                  title={crumb.name}
                  onClick={() => {
                    go(crumb.id);
                  }}
                >
                  {crumb.name}
                </button>
              )}
            </li>
          );
        })}
      </ol>
    </nav>
  );
}
