import {
  FreshStatusSchema,
  type CleanupAction,
  type DockerItem,
  type FreshStatus,
  type ReasonCode,
  type SafetyEvaluation,
  type SafetyTile,
  type Verdict,
  type WorktreeItem,
} from '@shared/contracts';

/**
 * The scanned item being judged. `safety` is omitted so a scanner can call evaluateSafety
 * while it is still building the item that will carry the result.
 */
export type SafetyItem = Omit<WorktreeItem, 'safety'> | Omit<DockerItem, 'safety'>;

type WorktreeFresh = Extract<FreshStatus, { kind: 'worktree' }>;
type DockerFresh = Extract<FreshStatus, { kind: 'docker' }>;

function blocked(tile: SafetyTile, reasons: ReasonCode[]): SafetyEvaluation {
  return {
    removable: false,
    needsOverride: false,
    needsTypedConfirm: false,
    verdict: 'Keep',
    tile,
    reasons,
  };
}

function allowed(
  verdict: Verdict,
  tile: SafetyTile,
  reasons: ReasonCode[],
  controls: { override?: boolean; typedConfirm?: boolean } = {},
): SafetyEvaluation {
  return {
    removable: true,
    needsOverride: controls.override === true,
    needsTypedConfirm: controls.typedConfirm === true,
    verdict,
    tile,
    reasons,
  };
}

/** Result for anything the policy cannot positively classify: Keep and not removable. */
function failClosed(): SafetyEvaluation {
  return blocked('unknown', []);
}

function evaluateWorktree(
  item: Omit<WorktreeItem, 'safety'>,
  status: WorktreeFresh,
  action: CleanupAction,
): SafetyEvaluation {
  // Primary-ness never changes, so either side saying so is enough.
  const primary = status.primary || item.flags.primary;

  if (action === 'clear_build_dirs') {
    if (primary) return blocked('primary', ['primary']);
    if (status.missing) return blocked('unknown', ['missing']);
    if (!status.volumeMounted) return blocked('unknown', ['volume_unmounted']);
    return allowed('Safe', 'unreferenced', []);
  }

  if (primary) return blocked('primary', ['primary']);

  if (status.missing || status.prunable) {
    const why: ReasonCode[] = [];
    if (status.missing) why.push('missing');
    if (status.prunable) why.push('prunable');
    if (!status.volumeMounted) return blocked('unknown', ['volume_unmounted', ...why]);
    // A lock is the user's explicit "keep this" (often for a removable drive): never Safe.
    if (status.locked) return allowed('Review', 'stale', [...why, 'locked'], { override: true });
    return allowed('Safe', 'unreferenced', why);
  }

  const risks: ReasonCode[] = [];
  if (status.dirty) risks.push('dirty');
  if (status.operationInProgress) risks.push('operation_in_progress');
  if (status.unpushed === 'unknown') risks.push('unpushed_unknown');
  else if (status.unpushed > 0) risks.push('unpushed');
  if (status.locked) risks.push('locked');
  if (status.detached) risks.push('detached');

  if (risks.length > 0) {
    const tile: SafetyTile =
      status.dirty || status.operationInProgress
        ? 'uncommitted'
        : status.unpushed !== 0
          ? 'unpushed'
          : 'stale';
    return allowed('Review', tile, risks, { override: true });
  }

  if (status.merged) return allowed('Safe', 'merged', ['merged']);
  if (status.stale) return allowed('Review', 'stale', ['stale']);
  return allowed('Keep', 'active', ['recently_touched']);
}

/** Keep and not removable while a container may use it, or when use cannot be determined. */
function blockedByUse(inUse: boolean | 'unknown', inUseTile: SafetyTile): SafetyEvaluation | null {
  if (inUse === 'unknown') return blocked('unknown', ['in_use_unknown']);
  if (inUse) return blocked(inUseTile, ['in_use']);
  return null;
}

function evaluateDocker(item: Omit<DockerItem, 'safety'>, status: DockerFresh): SafetyEvaluation {
  if (!status.daemonOk) return blocked('unknown', ['daemon_unavailable']);

  switch (status.dockerKind) {
    case 'action':
      return allowed('Safe', 'unreferenced', []);
    case 'container':
      return (
        blockedByUse(status.inUse, 'active') ??
        allowed('Review', 'stale', ['unreferenced_no_signal'])
      );
    case 'image':
      return (
        blockedByUse(status.inUse, 'in_use') ??
        (item.meta.dangling === true
          ? allowed('Safe', 'unreferenced', [])
          : allowed('Review', 'stale', ['unreferenced_no_signal']))
      );
    case 'volume':
      return (
        blockedByUse(status.inUse, 'in_use') ??
        (status.databaseSignal
          ? allowed('Keep', 'database', ['database_volume'], { typedConfirm: true })
          : allowed('Review', 'stale', ['unreferenced_no_signal']))
      );
  }
}

/**
 * The single source of truth for verdicts, tiles, plan building and the execute-time
 * re-check. Pure. First matching rule wins; anything it cannot positively classify
 * (malformed or mismatched fresh status, wrong action for the kind) fails closed.
 *
 * `fresh` is authoritative for every mutable fact; `item` supplies identity (kind,
 * primary-ness, Docker dangling).
 */
export function evaluateSafety(
  item: SafetyItem,
  fresh: FreshStatus,
  action: CleanupAction = 'remove',
): SafetyEvaluation {
  const parsed = FreshStatusSchema.safeParse(fresh);
  if (!parsed.success) return failClosed();
  const status = parsed.data;

  if (status.kind === 'worktree') {
    if ('dockerKind' in item) return failClosed();
    return evaluateWorktree(item, status, action);
  }

  if (!('dockerKind' in item) || item.dockerKind !== status.dockerKind) return failClosed();
  if (action === 'clear_build_dirs') return failClosed();
  return evaluateDocker(item, status);
}
