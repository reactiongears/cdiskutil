import { parseItemId, type CleanupAction, type ItemId } from '@shared/contracts';

/**
 * True when a 'partial' result means the item is gone for good: removing a worktree can leave its
 * branch behind (the delete was refused), and main drops such a worktree from its registry, so it
 * can no longer be planned. clear_build_dirs is different: a partial run leaves the worktree in
 * place, so it stays queued and retryable. Docker items keep their partial state either way.
 */
export function partialMeansGone(itemId: ItemId, action: CleanupAction): boolean {
  return action !== 'clear_build_dirs' && parseItemId(itemId)?.kind === 'worktree';
}
