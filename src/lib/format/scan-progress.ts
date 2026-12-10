/**
 * Display values for a running scan: how far along it is and what it is doing. Pure: no I/O,
 * no platform imports.
 */
import type { ScanPhase, ScanProgress } from '@shared/contracts';

type RunningPhase = Exclude<ScanPhase, 'failed'>;

/**
 * The slice of the bar each phase owns, in percent. Phases run in this order, so the bar never
 * moves backwards. Discover and docker report no unit count and rest at the start of their slice.
 */
const PHASE_BANDS: Record<RunningPhase, readonly [start: number, end: number]> = {
  discover: [0, 5],
  git: [5, 35],
  size: [35, 90],
  docker: [90, 99],
};

/** A running scan never reads 100: the finished result replaces the progress instead. */
export const MAX_RUNNING_PERCENT = 99;

const PHASE_LABELS: Record<ScanPhase, string> = {
  discover: 'Finding repositories',
  git: 'Reading git state',
  size: 'Measuring sizes',
  docker: 'Checking Docker',
  failed: 'Scan failed',
};

export function scanPhaseLabel(phase: ScanPhase): string {
  return PHASE_LABELS[phase];
}

/**
 * Whole percent (0 to 99) of a running scan. Inside a phase the bar follows `done` of `total`
 * when the phase counts its units; otherwise it holds at the start of the phase's slice.
 * `null` (no progress event yet) and a failed scan read 0.
 */
export function scanPercent(progress: ScanProgress | null): number {
  if (progress === null || progress.phase === 'failed') return 0;
  const [start, end] = PHASE_BANDS[progress.phase];
  const { done = 0, total = 0 } = progress;
  // Multiply before dividing: a whole-number share stays exact instead of landing just below it.
  const share = total > 0 ? ((end - start) * Math.min(Math.max(done, 0), total)) / total : 0;
  return Math.min(MAX_RUNNING_PERCENT, Math.floor(start + share));
}
