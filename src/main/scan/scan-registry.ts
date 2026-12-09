// The scan registry: what main knows about every item of the latest scan, keyed by ItemId.
// The renderer only ever sends ids (spec 5.1); plans, details and the executor resolve them
// here and never take paths, commands or fingerprints from the renderer.
import type { DockerItem, DockerItemKind, WorktreeItem } from '@shared/contracts';

export interface RegisteredWorktree {
  kind: 'worktree';
  itemId: string;
  /** The realpath carried by the ItemId (wt:<realpath>). */
  realpath: string;
  /** Absolute git common dir of the repo; empty when it could not be resolved. */
  repoCommonDir: string;
  /** worktreeFingerprint of the scanned state (HEAD, flags, dirty count, operation). */
  fingerprint: string;
  item: WorktreeItem;
}

export interface RegisteredDocker {
  kind: 'docker';
  itemId: string;
  dockerKind: DockerItemKind;
  dockerId: string;
  /** Docker id + CreatedAt (spec 4). */
  fingerprint: string;
  item: DockerItem;
}

export type RegisteredItem = RegisteredWorktree | RegisteredDocker;

export function dockerFingerprint(item: Pick<DockerItem, 'dockerId' | 'createdAt'>): string {
  return `${item.dockerId}:${item.createdAt}`;
}

export class ScanRegistry {
  private items = new Map<string, RegisteredItem>();

  /** Replaces the whole registry (a finished scan or the cache loaded at startup). */
  replace(entries: readonly RegisteredItem[]): void {
    this.items = new Map(entries.map((entry) => [entry.itemId, entry]));
  }

  get(itemId: string): RegisteredItem | undefined {
    return this.items.get(itemId);
  }

  getWorktree(itemId: string): RegisteredWorktree | undefined {
    const entry = this.items.get(itemId);
    return entry?.kind === 'worktree' ? entry : undefined;
  }

  getDocker(itemId: string): RegisteredDocker | undefined {
    const entry = this.items.get(itemId);
    return entry?.kind === 'docker' ? entry : undefined;
  }

  has(itemId: string): boolean {
    return this.items.has(itemId);
  }

  list(): RegisteredItem[] {
    return [...this.items.values()];
  }

  get size(): number {
    return this.items.size;
  }
}
