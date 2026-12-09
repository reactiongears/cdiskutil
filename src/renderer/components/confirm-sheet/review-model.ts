import type { ItemId, PlanItem } from '@shared/contracts';

/** What the user has done in the sheet. Typed text is kept verbatim: no trimming, no case folding. */
export interface ReviewControls {
  overrides: ReadonlySet<ItemId>;
  typed: Readonly<Record<ItemId, string>>;
}

export const EMPTY_CONTROLS: ReviewControls = { overrides: new Set(), typed: {} };

/** dk:action items count what Docker says it can reclaim; everything else its own size. */
export function itemBytes(item: PlanItem): number | null {
  return item.kind === 'docker_action' ? (item.reclaimableBytes ?? null) : item.sizeBytes;
}

export function typedMatches(item: PlanItem, typed: string): boolean {
  return item.expectedTypedName !== undefined && typed === item.expectedTypedName;
}

/** Included items are the ones main would actually remove if the user confirmed now. */
export function isIncluded(item: PlanItem, controls: ReviewControls): boolean {
  const { evaluation } = item;
  if (!evaluation.removable) return false;
  if (evaluation.needsOverride && !controls.overrides.has(item.itemId)) return false;
  if (evaluation.needsTypedConfirm && !typedMatches(item, controls.typed[item.itemId] ?? '')) {
    return false;
  }
  return true;
}

export function includedItems(items: readonly PlanItem[], controls: ReviewControls): PlanItem[] {
  return items.filter((item) => isIncluded(item, controls));
}

export function totalBytes(items: readonly PlanItem[]): number {
  return items.reduce((sum, item) => sum + (itemBytes(item) ?? 0), 0);
}

/** True while any removable item still needs its typed confirmation. */
export function hasUnmetTypedConfirm(
  items: readonly PlanItem[],
  controls: ReviewControls,
): boolean {
  return items.some(
    (item) =>
      item.evaluation.removable &&
      item.evaluation.needsTypedConfirm &&
      !typedMatches(item, controls.typed[item.itemId] ?? ''),
  );
}

export interface ConfirmSelections {
  overrides: ItemId[];
  typedConfirms: Record<ItemId, string>;
}

/** The plan:confirm arguments the sheet owns: checked overrides and typed text, verbatim. */
export function confirmSelections(
  items: readonly PlanItem[],
  controls: ReviewControls,
): ConfirmSelections {
  const overrides: ItemId[] = [];
  const typedConfirms: Record<ItemId, string> = {};
  for (const item of items) {
    if (item.evaluation.needsOverride && controls.overrides.has(item.itemId)) {
      overrides.push(item.itemId);
    }
    const typed = controls.typed[item.itemId];
    if (item.evaluation.needsTypedConfirm && typed !== undefined && typed !== '') {
      typedConfirms[item.itemId] = typed;
    }
  }
  return { overrides, typedConfirms };
}

export function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

export function formatCountdown(ms: number): string {
  const totalSeconds = Math.max(0, Math.ceil(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}
