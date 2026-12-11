import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { buildHierarchy, type HierarchyNode } from '@lib/sunburst/build-hierarchy';
import { buildFixtureScan } from '../../../ipc/fixtures';
import { useUiStore } from '../../../state/ui-store';
import { ZoomBreadcrumb } from '../zoom-breadcrumb';

const initialUi = useUiStore.getState();
const scan = buildFixtureScan();
const worktree = scan.worktrees.find((item) => item.breakdown.length > 0);
if (worktree === undefined) throw new Error('fixture has no worktree with a breakdown');
const folder = worktree.breakdown.find((entry) => !entry.path.includes('/'));
if (folder === undefined) throw new Error('fixture worktree has no top-level folder');
const folderName = folder.path;
const folderId = `${worktree.itemId}#${folderName}`;

/** Ids from the root down to `id` in the fixture hierarchy. */
function chainTo(id: string): HierarchyNode[] {
  const walk = (node: HierarchyNode): HierarchyNode[] | null => {
    if (node.id === id) return [node];
    for (const child of node.children ?? []) {
      const found = walk(child);
      if (found) return [node, ...found];
    }
    return null;
  };
  const chain = walk(buildHierarchy(scan));
  if (chain === null) throw new Error(`no node ${id}`);
  return chain;
}
const chain = chainTo(folderId);
// root, Worktrees, repo, worktree, folder
const [, , repoNode, worktreeNode] = chain;
if (repoNode === undefined || worktreeNode === undefined) throw new Error('short chain');

beforeEach(() => {
  useUiStore.setState(initialUi, true);
});

function nav(): HTMLElement {
  return screen.getByRole('navigation', { name: 'Chart location' });
}

function crumbNames(): string[] {
  return within(nav())
    .getAllByRole('listitem')
    .map((item) => item.textContent ?? '');
}

function zoom(id: string | null): void {
  act(() => {
    useUiStore.getState().setZoomRootId(id);
  });
}

describe('ZoomBreadcrumb', () => {
  it('shows only the root at the top, with Back and Forward disabled', () => {
    render(<ZoomBreadcrumb result={scan} />);
    expect(crumbNames()).toEqual(['Disk usage']);
    expect(screen.getByRole('button', { name: 'Back' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Forward' })).toBeDisabled();
    expect(within(nav()).getByText('Disk usage')).toHaveAttribute('aria-current', 'location');
  });

  it('shows the path down to the zoomed folder and jumps to any crumb', () => {
    render(<ZoomBreadcrumb result={scan} />);
    zoom(folderId);
    expect(crumbNames()).toEqual(chain.map((node) => node.name));

    fireEvent.click(within(nav()).getByRole('button', { name: repoNode.name }));
    expect(useUiStore.getState().zoomRootId).toBe(repoNode.id);

    fireEvent.click(within(nav()).getByRole('button', { name: 'Disk usage' }));
    expect(useUiStore.getState().zoomRootId).toBeNull();
  });

  it('Back goes up one level and Forward returns down the same path', () => {
    render(<ZoomBreadcrumb result={scan} />);
    zoom(folderId);
    expect(screen.getByRole('button', { name: 'Forward' })).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(useUiStore.getState().zoomRootId).toBe(worktreeNode.id);
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(useUiStore.getState().zoomRootId).toBe(repoNode.id);

    fireEvent.click(screen.getByRole('button', { name: 'Forward' }));
    expect(useUiStore.getState().zoomRootId).toBe(worktreeNode.id);
    fireEvent.click(screen.getByRole('button', { name: 'Forward' }));
    expect(useUiStore.getState().zoomRootId).toBe(folderId);
    expect(screen.getByRole('button', { name: 'Forward' })).toBeDisabled();
  });

  it('forgets the forward path after zooming somewhere off it', () => {
    render(<ZoomBreadcrumb result={scan} />);
    zoom(folderId);
    zoom(null);
    expect(screen.getByRole('button', { name: 'Forward' })).toBeEnabled();
    zoom('cat:docker');
    expect(screen.getByRole('button', { name: 'Forward' })).toBeDisabled();
  });
});
