import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import type { SafetyEvaluation, ScanResult } from '@shared/contracts';
import { formatBytes } from '@lib/format/format';
import { buildHierarchy, type HierarchyNode } from '@lib/sunburst/build-hierarchy';
import styles from './sunburst.module.css';

/** One visible row of the tree table. */
interface TreeRow {
  node: HierarchyNode;
  /** 1-based depth (the root is level 1), as aria-level wants. */
  level: number;
  /** 1-based position among its siblings, and how many siblings there are. */
  position: number;
  setSize: number;
  parentId: string | null;
  hasChildren: boolean;
  expanded: boolean;
}

/** Children largest first, as the chart orders them; ties break on id so the order is stable. */
function sortedChildren(node: HierarchyNode): HierarchyNode[] {
  return [...(node.children ?? [])].sort(
    (a, b) => b.sizeBytes - a.sizeBytes || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
}

/** Rows that are visible given which nodes are expanded, in display order. */
function visibleRows(root: HierarchyNode, expanded: ReadonlySet<string>): TreeRow[] {
  const rows: TreeRow[] = [];
  const visit = (
    node: HierarchyNode,
    level: number,
    position: number,
    setSize: number,
    parentId: string | null,
  ): void => {
    const kids = sortedChildren(node);
    const open = kids.length > 0 && expanded.has(node.id);
    rows.push({
      node,
      level,
      position,
      setSize,
      parentId,
      hasChildren: kids.length > 0,
      expanded: open,
    });
    if (!open) return;
    kids.forEach((kid, i) => {
      visit(kid, level + 1, i + 1, kids.length, node.id);
    });
  };
  visit(root, 1, 1, 1, null);
  return rows;
}

/** Number of nodes in the hierarchy, the root included. */
export function countNodes(root: HierarchyNode): number {
  let total = 1;
  for (const child of root.children ?? []) total += countNodes(child);
  return total;
}

/** The root and its direct children start expanded; everything below starts collapsed. */
function initiallyExpanded(root: HierarchyNode): ReadonlySet<string> {
  return new Set([root.id, ...(root.children ?? []).map((child) => child.id)]);
}

function verdictText(evaluation: SafetyEvaluation | undefined): string {
  if (evaluation === undefined) return '—';
  return `${evaluation.verdict} · ${evaluation.tile.replace(/_/g, ' ')}`;
}

/**
 * The List view of the Overview: the same size hierarchy as the sunburst, as an ARIA treegrid.
 * It is the screen-reader path to the chart's data. Each row has aria-level, aria-expanded (for
 * rows with children), its size and the verdict of the scanned item it stands for.
 *
 * Keyboard: Up/Down/Home/End move between visible rows; Right expands a collapsed row, or moves
 * to the first child of an expanded one; Left collapses an expanded row, or moves to the parent;
 * Enter and Space toggle. The tab stop is one row (roving tabindex).
 */
export function SizeTreeTable({ result }: { result: ScanResult }): ReactNode {
  const root = useMemo(() => buildHierarchy(result), [result]);
  const safety = useMemo(() => {
    const map = new Map<string, SafetyEvaluation>();
    for (const item of result.worktrees) map.set(item.itemId, item.safety);
    for (const item of result.dockerItems) map.set(item.itemId, item.safety);
    return map;
  }, [result]);
  const total = useMemo(() => countNodes(root), [root]);

  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => initiallyExpanded(root));
  const [activeId, setActiveId] = useState(root.id);
  const rows = useMemo(() => visibleRows(root, expanded), [root, expanded]);
  const rowRefs = useRef(new Map<string, HTMLTableRowElement>());
  const focusRequest = useRef<string | null>(null);

  // A row that vanished (a rescan, or its ancestor was collapsed) hands the tab stop to the root.
  const tabStopId = rows.some((row) => row.node.id === activeId) ? activeId : root.id;

  useEffect(() => {
    const id = focusRequest.current;
    if (id === null) return;
    focusRequest.current = null;
    rowRefs.current.get(id)?.focus();
  });

  const setOpen = (id: string, open: boolean): void => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (open) next.add(id);
      else next.delete(id);
      return next;
    });
  };

  const moveTo = (row: TreeRow | undefined): void => {
    if (row === undefined) return;
    setActiveId(row.node.id);
    focusRequest.current = row.node.id;
  };

  const onKeyDown = (
    event: KeyboardEvent<HTMLTableRowElement>,
    row: TreeRow,
    index: number,
  ): void => {
    // Keys typed inside the row's own controls (none today) are left alone.
    if (event.target !== event.currentTarget) return;
    switch (event.key) {
      case 'ArrowDown':
        moveTo(rows[index + 1]);
        break;
      case 'ArrowUp':
        moveTo(rows[index - 1]);
        break;
      case 'Home':
        moveTo(rows[0]);
        break;
      case 'End':
        moveTo(rows[rows.length - 1]);
        break;
      case 'ArrowRight':
        if (row.hasChildren && !row.expanded) setOpen(row.node.id, true);
        else if (row.hasChildren) moveTo(rows[index + 1]);
        break;
      case 'ArrowLeft':
        if (row.hasChildren && row.expanded) setOpen(row.node.id, false);
        else moveTo(rows.find((candidate) => candidate.node.id === row.parentId));
        break;
      case 'Enter':
      case ' ':
        if (row.hasChildren) setOpen(row.node.id, !row.expanded);
        break;
      default:
        return;
    }
    event.preventDefault();
  };

  return (
    <table role="treegrid" aria-label="Disk usage by size" className={styles.tree}>
      <caption className={styles.srOnly}>{`${total} entries`}</caption>
      <thead>
        <tr>
          <th scope="col">Name</th>
          <th scope="col" className={styles.treeNum}>
            Size
          </th>
          <th scope="col">Verdict</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row, index) => {
          const id = row.node.id;
          const evaluation =
            row.node.itemId === undefined ? undefined : safety.get(row.node.itemId);
          return (
            <tr
              key={id}
              ref={(el) => {
                if (el === null) rowRefs.current.delete(id);
                else rowRefs.current.set(id, el);
              }}
              className={styles.treeRow}
              tabIndex={id === tabStopId ? 0 : -1}
              aria-level={row.level}
              aria-posinset={row.position}
              aria-setsize={row.setSize}
              aria-expanded={row.hasChildren ? row.expanded : undefined}
              data-row-id={id}
              onKeyDown={(event) => {
                onKeyDown(event, row, index);
              }}
              onClick={() => {
                setActiveId(id);
                if (row.hasChildren) setOpen(id, !row.expanded);
              }}
            >
              <td>
                <div className={styles.treeName}>
                  {Array.from({ length: row.level - 1 }, (_, depth) => (
                    <span key={depth} className={styles.indent} aria-hidden="true" />
                  ))}
                  <span className={styles.chevron} aria-hidden="true">
                    {row.hasChildren ? (row.expanded ? '▾' : '▸') : ''}
                  </span>
                  <span className={styles.treeLabel}>{row.node.name}</span>
                </div>
              </td>
              <td className={styles.treeNum}>{formatBytes(row.node.sizeBytes)}</td>
              <td className={styles.treeVerdict}>{verdictText(evaluation)}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}
