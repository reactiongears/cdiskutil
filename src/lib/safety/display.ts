import type {
  PlanItem,
  ReasonCode,
  SafetyEvaluation,
  SafetyTile,
  WorktreeFlags,
} from '@shared/contracts';

/** Badge shown for a worktree row; null when none of the badge flags is set. */
export type WorktreeBadge = Extract<
  SafetyTile,
  'primary' | 'uncommitted' | 'unpushed' | 'merged' | 'stale'
>;

/**
 * Display badge by precedence primary > uncommitted > unpushed > merged > stale.
 * An unknown upstream counts as unpushed (the same fail-closed reading evaluateSafety uses).
 */
export function displayBadge(
  flags: Pick<WorktreeFlags, 'primary' | 'dirty' | 'unpushed' | 'merged' | 'stale'>,
): WorktreeBadge | null {
  if (flags.primary) return 'primary';
  if (flags.dirty) return 'uncommitted';
  if (flags.unpushed !== 0) return 'unpushed';
  if (flags.merged) return 'merged';
  if (flags.stale) return 'stale';
  return null;
}

export type TileBucket = 'safe' | 'review' | 'unsaved' | 'keep';

/** The only mapping from an evaluation tile to an Overview bucket. */
const TILE_BUCKET: Record<SafetyTile, TileBucket> = {
  merged: 'safe',
  unreferenced: 'safe',
  stale: 'review',
  uncommitted: 'unsaved',
  unpushed: 'unsaved',
  primary: 'keep',
  active: 'keep',
  in_use: 'keep',
  database: 'keep',
  unknown: 'keep',
};

export function tileBucket(tile: SafetyTile): TileBucket {
  return TILE_BUCKET[tile];
}

export type TileSummary = Record<TileBucket, number>;

export interface TileSource {
  sizeBytes: number | null;
  safety: Pick<SafetyEvaluation, 'tile'>;
}

/** Items directly, or a scan result (worktrees plus Docker items). */
export type TileInput =
  readonly TileSource[] | { worktrees: readonly TileSource[]; dockerItems: readonly TileSource[] };

/**
 * Overview tile totals in bytes: safe now / worth a look / has unsaved work / keep.
 * Buckets by evaluation.tile only; an item with no size yet counts as 0.
 */
export function summarizeTiles(input: TileInput): TileSummary {
  const items = 'worktrees' in input ? [...input.worktrees, ...input.dockerItems] : input;
  const summary: TileSummary = { safe: 0, review: 0, unsaved: 0, keep: 0 };
  for (const item of items) {
    summary[tileBucket(item.safety.tile)] += item.sizeBytes ?? 0;
  }
  return summary;
}

const REASON_COPY: Record<ReasonCode, string> = {
  primary: 'This is the main checkout. It is never removed.',
  dirty: 'It has uncommitted changes that would be lost.',
  operation_in_progress: 'A rebase, merge or similar operation is in progress.',
  unpushed: 'It has commits that exist only on this machine.',
  unpushed_unknown:
    'There is no upstream to compare against, so unpushed commits cannot be ruled out.',
  locked: 'It is locked in Git.',
  detached: 'It is on a detached HEAD, so its commits may not be on any branch.',
  missing: 'Its folder is already gone; only Git bookkeeping is left.',
  prunable: 'Git considers it stale and prunable.',
  volume_unmounted: 'The disk it lives on is not mounted, so it cannot be checked or removed.',
  merged: 'Its branch is fully merged.',
  stale: 'It has not been touched in a while.',
  recently_touched: 'It was used recently.',
  in_use: 'Something is using it right now.',
  in_use_unknown: 'Whether something is using it could not be determined.',
  database_volume: 'It looks like database data and is removed only after you type its name.',
  database_image: 'It looks like a database image.',
  unreferenced_no_signal: 'Nothing is using it, but nothing marks it as safe to discard either.',
  daemon_unavailable: 'Docker is not responding, so its state cannot be checked.',
  repo_unresolved:
    'Its Git repository could not be located, so it cannot be checked or removed. Rescan and try again.',
};

/** Fixed, app-authored explanation for a reason code. Never includes item text. */
export function reasonCopy(code: ReasonCode): string {
  return REASON_COPY[code];
}

function plural(count: number, one: string, many: string): string {
  return count === 1 ? one : many;
}

/**
 * Deterministic reassurance sentences for the confirmation sheet. Pass only the items the
 * user has included; reads each item's kind and evaluation and nothing else, so no item
 * text can reach the output.
 */
export function buildReassurance(includedItems: readonly PlanItem[]): string[] {
  const sentences: string[] = [];

  const worktrees = includedItems.filter((i) => i.kind === 'worktree' && i.evaluation.removable);
  const atRisk = worktrees.filter((i) => i.evaluation.needsOverride).length;
  const clean = worktrees.filter(
    (i) => !i.evaluation.needsOverride && i.evaluation.reasons.includes('merged'),
  ).length;

  if (worktrees.length > 0) {
    if (atRisk === 0 && clean === worktrees.length) {
      sentences.push(
        worktrees.length === 1
          ? 'The branch is merged and clean.'
          : `All ${worktrees.length} branches are merged and clean.`,
      );
    } else {
      if (clean > 0) {
        sentences.push(`${clean} of ${worktrees.length} branches are merged and clean.`);
      }
      if (atRisk > 0) {
        sentences.push(
          `${atRisk} ${plural(atRisk, 'worktree needs', 'worktrees need')} your override (uncommitted, unpushed, locked or detached work).`,
        );
      } else {
        sentences.push('No uncommitted or unpushed work is flagged.');
      }
    }
  }

  const docker = includedItems.filter((i) => i.kind !== 'worktree' && i.evaluation.removable);
  const prunes = docker.filter((i) => i.kind === 'docker_action').length;
  const objects = docker.length - prunes;
  if (prunes > 0) sentences.push('Docker prune actions remove only unused data.');
  if (objects > 0) {
    sentences.push(
      objects === 1
        ? 'The Docker item is not in use.'
        : `None of the ${objects} Docker items is in use.`,
    );
  }
  const databases = docker.filter((i) => i.evaluation.needsTypedConfirm).length;
  if (databases > 0) {
    sentences.push(
      `${databases} ${plural(databases, 'volume looks', 'volumes look')} like database data and ${plural(databases, 'needs', 'need')} typed confirmation.`,
    );
  }

  const blockedCount = includedItems.filter((i) => !i.evaluation.removable).length;
  if (blockedCount > 0) {
    sentences.push(
      `${blockedCount} ${plural(blockedCount, 'item is', 'items are')} blocked and will not be removed.`,
    );
  }

  return sentences;
}
