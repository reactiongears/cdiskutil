import type { ReactNode, Ref } from 'react';
import type { SafetyEvaluation, Verdict } from '@shared/contracts';
import { formatBytes } from '@lib/format/format';
import { reasonCopy } from '@lib/safety/display';
import styles from './sunburst.module.css';

/** Icon glyph per verdict. The label is always shown too, so the verdict never relies on hue. */
const VERDICT_GLYPH: Readonly<Record<Verdict, string>> = {
  Safe: '✓',
  Review: '!',
  Keep: '■',
};

export interface TooltipModel {
  path: string;
  size: string;
  /** Evaluation tile in words, e.g. "merged". Null for aggregate nodes. */
  status: string | null;
  verdict: Verdict | null;
  reason: string | null;
}

/**
 * Tooltip content for one segment. `safety` is the evaluation of the scanned item the segment
 * represents; aggregate nodes (repos, categories, folders, "smaller objects…") pass undefined
 * and show no status or verdict.
 */
export function tooltipModel(
  path: string,
  sizeBytes: number,
  safety: SafetyEvaluation | undefined,
): TooltipModel {
  const firstReason = safety?.reasons[0];
  return {
    path,
    size: formatBytes(sizeBytes),
    status: safety === undefined ? null : safety.tile.replace(/_/g, ' '),
    verdict: safety?.verdict ?? null,
    reason: firstReason === undefined ? null : reasonCopy(firstReason),
  };
}

function setPart(root: HTMLElement, name: string, text: string): void {
  const el = root.querySelector<HTMLElement>(`[data-part="${name}"]`);
  if (el !== null) el.textContent = text;
}

function setRow(root: HTMLElement, name: string, visible: boolean): void {
  const row = root.querySelector<HTMLElement>(`[data-row="${name}"]`);
  if (row !== null) row.hidden = !visible;
}

/** Writes tooltip text with textContent only (item text never reaches innerHTML). */
export function writeTooltip(root: HTMLElement, model: TooltipModel): void {
  setPart(root, 'path', model.path);
  setPart(root, 'size', model.size);
  setPart(root, 'status', model.status === null ? '' : `Status: ${model.status}`);
  setPart(root, 'glyph', model.verdict === null ? '' : VERDICT_GLYPH[model.verdict]);
  setPart(root, 'verdict', model.verdict ?? '');
  setPart(root, 'reason', model.reason ?? '');
  setRow(root, 'status', model.status !== null);
  setRow(root, 'verdict', model.verdict !== null);
  setRow(root, 'reason', model.reason !== null);
}

/**
 * Hover tooltip shell. Its text is written imperatively by writeTooltip, so hovering never
 * re-renders React. Hidden until the hover handler adds the visible class.
 */
export function SunburstTooltip({ ref }: { ref: Ref<HTMLDivElement> }): ReactNode {
  return (
    <div ref={ref} role="tooltip" className={styles.tooltip}>
      <div data-part="path" className={styles.tipPath} />
      <div data-part="size" />
      <div data-row="status" className={styles.tipRow} hidden>
        <span data-part="status" />
      </div>
      <div data-row="verdict" className={styles.tipRow} hidden>
        <span data-part="glyph" aria-hidden="true" className={styles.tipGlyph} />
        <span data-part="verdict" />
      </div>
      <div data-row="reason" className={styles.tipRow} hidden>
        <span data-part="reason" />
      </div>
    </div>
  );
}
