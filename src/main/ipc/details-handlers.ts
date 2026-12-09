// worktree:details, docker:details, settings:get and settings:set. Item ids are resolved against
// main's scan registry only; an id the registry does not know is NOT_FOUND. Registered by the
// composition root (CDU032a).
import type { SizeNode, WorktreeItem } from '@shared/contracts';
import type { ScanRegistry } from '../scan/scan-registry';
import type { SettingsService } from '../settings/settings-service';
import { IpcError, type IpcGateway } from './gateway';

export interface DetailsHandlerDeps {
  registry: ScanRegistry;
  settings: SettingsService;
}

const MAX_CHILDREN = 200;

interface MutableNode {
  name: string;
  /** Size reported for this folder itself; null when only its children are known. */
  own: number | null;
  children: Map<string, MutableNode>;
}

function toSizeNode(node: MutableNode): SizeNode {
  const all = [...node.children.values()]
    .map(toSizeNode)
    .sort((a, b) => b.sizeBytes - a.sizeBytes || (a.name < b.name ? -1 : 1));
  // The total counts every child; only the displayed list is capped.
  const childSum = all.reduce((sum, child) => sum + child.sizeBytes, 0);
  const children = all.slice(0, MAX_CHILDREN);
  const sizeBytes = Math.max(node.own ?? 0, childSum);
  return children.length > 0
    ? { name: node.name, sizeBytes, children }
    : { name: node.name, sizeBytes };
}

/**
 * The folder breakdown as a tree rooted at the worktree: `breakdown` paths are relative to the
 * worktree root, so "a/b" becomes a child "b" of "a". null while the size is unknown.
 */
export function buildSizeTree(item: WorktreeItem): SizeNode | null {
  if (item.sizeBytes === null) return null;
  const root: MutableNode = {
    name: item.repo || 'worktree',
    own: item.sizeBytes,
    children: new Map(),
  };
  for (const entry of item.breakdown) {
    const parts = entry.path.split('/').filter((part) => part !== '' && part !== '.');
    let node = root;
    for (const part of parts) {
      let next = node.children.get(part);
      if (next === undefined) {
        next = { name: part, own: null, children: new Map() };
        node.children.set(part, next);
      }
      node = next;
    }
    if (node !== root) node.own = entry.sizeBytes;
  }
  return toSizeNode(root);
}

export function registerDetailsHandlers(
  gateway: Pick<IpcGateway, 'registerHandler'>,
  deps: DetailsHandlerDeps,
): void {
  gateway.registerHandler('worktree:details', (itemId) => {
    const entry = deps.registry.getWorktree(itemId);
    if (entry === undefined)
      throw new IpcError('NOT_FOUND', 'That worktree is not in the latest scan');
    return { item: entry.item, tree: buildSizeTree(entry.item) };
  });

  gateway.registerHandler('docker:details', (itemId) => {
    const entry = deps.registry.getDocker(itemId);
    if (entry === undefined)
      throw new IpcError('NOT_FOUND', 'That Docker item is not in the latest scan');
    return {
      item: entry.item,
      usedBy: (entry.item.meta.referencedByContainers ?? []).slice(0, 100),
    };
  });

  gateway.registerHandler('settings:get', () => deps.settings.getView());

  gateway.registerHandler('settings:set', async (patch) => {
    await deps.settings.set(patch);
    return deps.settings.getView();
  });
}
