import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { formatBytes } from '@lib/format/format';
import { buildHierarchy } from '@lib/sunburst/build-hierarchy';
import { buildFixtureScan } from '../../../ipc/fixtures';
import { countNodes, SizeTreeTable } from '../size-tree-table';

// Tree-grid behaviour, not data volume: a short breakdown per worktree keeps the expand-all
// tests fast in jsdom (the full fixture carries hundreds of folders).
const full = buildFixtureScan();
const scan = {
  ...full,
  worktrees: full.worktrees.map((item) => ({ ...item, breakdown: item.breakdown.slice(0, 6) })),
};

function grid(): HTMLElement {
  return screen.getByRole('treegrid', { name: 'Disk usage by size' });
}

function bodyRows(): HTMLElement[] {
  // A selector, not getAllByRole: role queries are slow in jsdom on a fully expanded tree.
  return [...grid().querySelectorAll<HTMLElement>('tr[aria-level]')];
}

function rowNamed(name: string): HTMLElement {
  const row = bodyRows().find((r) => r.querySelector('td')?.textContent?.endsWith(name));
  if (row === undefined) throw new Error(`no row named ${name}`);
  return row;
}

describe('SizeTreeTable', () => {
  it('renders the root and its first levels, with aria-level, expanded state and sizes', () => {
    render(<SizeTreeTable result={scan} />);
    const root = buildHierarchy(scan);
    const rows = bodyRows();

    expect(rows[0]).toHaveAttribute('aria-level', '1');
    expect(rows[0]).toHaveAttribute('aria-expanded', 'true');
    expect(rows[0]).toHaveTextContent(formatBytes(root.sizeBytes));
    const levels = new Set(rows.map((r) => r.getAttribute('aria-level')));
    expect(levels).toEqual(new Set(['1', '2', '3']));
    // Level 3 rows (repos, Docker categories) start collapsed.
    const repo = rows.find((r) => r.getAttribute('aria-level') === '3');
    expect(repo).toHaveAttribute('aria-expanded', 'false');
  });

  it('shows the verdict label of each scanned item and a dash for groups', () => {
    render(<SizeTreeTable result={scan} />);
    const item = scan.worktrees[0];
    if (item === undefined) throw new Error('fixture has no worktrees');
    // Expand down to the worktree rows (root, category, repo), then find the item's row.
    expandAll(3);
    const label = `${item.safety.verdict} · ${item.safety.tile.replace(/_/g, ' ')}`;
    expect(within(grid()).getAllByText(label).length).toBeGreaterThan(0);
    expect(bodyRows()[0]).toHaveTextContent('—');
  });

  it('expands and collapses by keyboard', () => {
    render(<SizeTreeTable result={scan} />);
    const repo = bodyRows().find((r) => r.getAttribute('aria-level') === '3');
    if (repo === undefined) throw new Error('no level 3 row');
    const before = bodyRows().length;
    repo.focus();

    fireEvent.keyDown(repo, { key: 'ArrowRight' });
    expect(repo).toHaveAttribute('aria-expanded', 'true');
    expect(bodyRows().length).toBeGreaterThan(before);

    // Right on an expanded row moves to its first child; Left on a leaf goes back to the parent.
    fireEvent.keyDown(repo, { key: 'ArrowRight' });
    const child = document.activeElement as HTMLElement;
    expect(child).toHaveAttribute('aria-level', '4');
    fireEvent.keyDown(child, { key: 'ArrowLeft' });
    expect(document.activeElement).toBe(repo);

    fireEvent.keyDown(repo, { key: 'ArrowLeft' });
    expect(repo).toHaveAttribute('aria-expanded', 'false');
    expect(bodyRows()).toHaveLength(before);

    fireEvent.keyDown(repo, { key: 'Enter' });
    expect(repo).toHaveAttribute('aria-expanded', 'true');
    fireEvent.keyDown(repo, { key: ' ' });
    expect(repo).toHaveAttribute('aria-expanded', 'false');
  });

  it('moves between rows with Up, Down, Home and End and keeps one tab stop', () => {
    render(<SizeTreeTable result={scan} />);
    const rows = bodyRows();
    rows[0]?.focus();

    fireEvent.keyDown(rows[0]!, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(bodyRows()[1]);
    fireEvent.keyDown(document.activeElement!, { key: 'End' });
    expect(document.activeElement).toBe(bodyRows()[bodyRows().length - 1]);
    fireEvent.keyDown(document.activeElement!, { key: 'Home' });
    expect(document.activeElement).toBe(bodyRows()[0]);
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(bodyRows()[0]);

    const stops = bodyRows().filter((r) => r.getAttribute('tabindex') === '0');
    expect(stops).toHaveLength(1);
  });

  it('the row count matches the hierarchy once everything is expanded', () => {
    render(<SizeTreeTable result={scan} />);
    const total = countNodes(buildHierarchy(scan));
    expect(grid().querySelector('caption')).toHaveTextContent(`${total} entries`);

    expandAll();

    expect(bodyRows()).toHaveLength(total);
    // aria-setsize and aria-posinset describe each row's siblings.
    for (const row of bodyRows()) {
      const pos = Number(row.getAttribute('aria-posinset'));
      const size = Number(row.getAttribute('aria-setsize'));
      expect(pos).toBeGreaterThanOrEqual(1);
      expect(pos).toBeLessThanOrEqual(size);
    }
    expect(rowNamed('Disk usage')).toHaveAttribute('aria-level', '1');
  });

  it('clicking a row with children toggles it', () => {
    render(<SizeTreeTable result={scan} />);
    const repo = bodyRows().find((r) => r.getAttribute('aria-level') === '3');
    if (repo === undefined) throw new Error('no level 3 row');
    fireEvent.click(repo);
    expect(repo).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(repo);
    expect(repo).toHaveAttribute('aria-expanded', 'false');
  });
});

/** Presses Right on every collapsed row (up to `maxLevel`) until none is left. */
function expandAll(maxLevel = Number.POSITIVE_INFINITY): void {
  // One pass expands every row collapsed so far; the next pass picks up the newly shown ones.
  for (let guard = 0; guard < 50; guard += 1) {
    const collapsed = bodyRows().filter(
      (r) =>
        r.getAttribute('aria-expanded') === 'false' &&
        Number(r.getAttribute('aria-level')) <= maxLevel,
    );
    if (collapsed.length === 0) return;
    for (const row of collapsed) fireEvent.keyDown(row, { key: 'ArrowRight' });
  }
  throw new Error('rows kept collapsing');
}
