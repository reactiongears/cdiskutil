import { create } from 'zustand';
import type { CleanupAction, ExecResult, ItemId, ScanResult } from '@shared/contracts';
import { partialMeansGone } from './cleanup-outcome';

// Hover itself is a ref plus a CSS class (spec 3.6). The only hover-derived store field is
// `inspectId`, which the sunburst writes (never reads) so the details panel can follow it.

/** 'main' is the Overview screen. */
export type Route = 'welcome' | 'main' | 'worktrees' | 'docker' | 'queue' | 'settings';
export type TableId = 'worktrees' | 'docker';

/** Snapshot of a queued item, so the queue renders even after a rescan drops the row. */
export interface QueueEntry {
  itemId: ItemId;
  label: string;
  sizeBytes: number | null;
  /** The user acknowledged an override for this item. */
  override: boolean;
}

export type SheetSource = 'queue' | 'chat' | 'direct';
export type SheetPhase = 'review' | 'executing' | 'result';

export interface SheetState {
  source: SheetSource;
  planId: string;
  phase: SheetPhase;
  stale: boolean;
}

export interface Notice {
  id: number;
  text: string;
}

export interface UiState {
  route: Route;
  selectedNodeId: string | null;
  zoomRootId: string | null;
  /**
   * The focus the current zoom was entered from. A "<parent>/~small" focus merges slivers at
   * the scale it was displayed at, so the layout needs it.
   */
  zoomContextId: string | null;
  /** The segment the pointer or keyboard focus is on (null: none). Written by the sunburst. */
  inspectId: string | null;
  selection: Record<TableId, ReadonlySet<ItemId>>;
  cleanupQueue: ReadonlyMap<ItemId, QueueEntry>;
  sheet: SheetState | null;
  notices: readonly Notice[];
  setRoute: (route: Route) => void;
  setSelectedNodeId: (id: string | null) => void;
  setZoomRootId: (id: string | null, contextId?: string | null) => void;
  setInspectId: (id: string | null) => void;
  setSelection: (table: TableId, ids: Iterable<ItemId>) => void;
  toggleSelected: (table: TableId, id: ItemId) => void;
  clearSelection: (table?: TableId) => void;
  addToQueue: (entries: readonly QueueEntry[]) => void;
  removeFromQueue: (ids: Iterable<ItemId>) => void;
  clearQueue: () => void;
  /** Replaces any open sheet; never touches the queue. */
  openSheet: (sheet: { source: SheetSource; planId: string }) => void;
  setSheetPhase: (phase: SheetPhase) => void;
  closeSheet: () => void;
  pushNotice: (text: string) => void;
  dismissNotice: (id: number) => void;
  /** Reconciles selection, queue and sheet after a final, error-free scan result. */
  reconcileScan: (result: ScanResult, options?: { markStale?: boolean }) => void;
  /**
   * Drops items a cleanup run removed or found already gone, silently. A partly removed worktree
   * counts as gone too unless the run only cleared build folders (`action` defaults to 'remove').
   */
  applyCleanupResult: (results: readonly ExecResult[], action?: CleanupAction) => void;
}

let noticeSeq = 0;

function withoutIds(
  selection: UiState['selection'],
  gone: ReadonlySet<ItemId>,
): UiState['selection'] {
  const next = {} as Record<TableId, ReadonlySet<ItemId>>;
  for (const table of Object.keys(selection) as TableId[]) {
    next[table] = new Set([...selection[table]].filter((id) => !gone.has(id)));
  }
  return next;
}

function queueWithout(
  queue: ReadonlyMap<ItemId, QueueEntry>,
  gone: ReadonlySet<ItemId>,
): ReadonlyMap<ItemId, QueueEntry> {
  return new Map([...queue].filter(([id]) => !gone.has(id)));
}

export const useUiStore = create<UiState>()((set) => ({
  route: 'main',
  selectedNodeId: null,
  zoomRootId: null,
  zoomContextId: null,
  inspectId: null,
  selection: { worktrees: new Set(), docker: new Set() },
  cleanupQueue: new Map(),
  sheet: null,
  notices: [],
  setRoute: (route) => {
    set({ route });
  },
  setSelectedNodeId: (selectedNodeId) => {
    set({ selectedNodeId });
  },
  setZoomRootId: (zoomRootId, contextId = null) => {
    set({ zoomRootId, zoomContextId: contextId, inspectId: null });
  },
  setInspectId: (inspectId) => {
    set({ inspectId });
  },
  setSelection: (table, ids) => {
    set((state) => ({ selection: { ...state.selection, [table]: new Set(ids) } }));
  },
  toggleSelected: (table, id) => {
    set((state) => {
      const next = new Set(state.selection[table]);
      if (!next.delete(id)) next.add(id);
      return { selection: { ...state.selection, [table]: next } };
    });
  },
  clearSelection: (table) => {
    set((state) => ({
      selection: table
        ? { ...state.selection, [table]: new Set() }
        : { worktrees: new Set(), docker: new Set() },
    }));
  },
  addToQueue: (entries) => {
    set((state) => {
      const next = new Map(state.cleanupQueue);
      for (const entry of entries) next.set(entry.itemId, entry);
      return { cleanupQueue: next };
    });
  },
  removeFromQueue: (ids) => {
    set((state) => ({ cleanupQueue: queueWithout(state.cleanupQueue, new Set(ids)) }));
  },
  clearQueue: () => {
    set({ cleanupQueue: new Map() });
  },
  openSheet: ({ source, planId }) => {
    set({ sheet: { source, planId, phase: 'review', stale: false } });
  },
  setSheetPhase: (phase) => {
    set((state) => (state.sheet ? { sheet: { ...state.sheet, phase } } : state));
  },
  closeSheet: () => {
    set({ sheet: null });
  },
  pushNotice: (text) => {
    noticeSeq += 1;
    const notice = { id: noticeSeq, text };
    set((state) => ({ notices: [...state.notices, notice] }));
  },
  dismissNotice: (id) => {
    set((state) => ({ notices: state.notices.filter((notice) => notice.id !== id) }));
  },
  reconcileScan: (result, options) => {
    // Partial snapshots and failed scans carry incomplete item lists: never prune from them.
    if (!result.final || result.error) return;
    const live = new Set<ItemId>([
      ...result.worktrees.map((item) => item.itemId),
      ...result.dockerItems.map((item) => item.itemId),
    ]);
    set((state) => {
      const vanishedFromQueue = [...state.cleanupQueue.keys()].filter((id) => !live.has(id));
      const gone = new Set<ItemId>(vanishedFromQueue);
      for (const ids of Object.values(state.selection)) {
        for (const id of ids) if (!live.has(id)) gone.add(id);
      }
      const markStale = options?.markStale ?? true;
      const sheet =
        state.sheet && state.sheet.phase === 'review' && markStale
          ? { ...state.sheet, stale: true }
          : state.sheet;
      const patch: Partial<UiState> = { sheet };
      if (gone.size > 0) {
        patch.selection = withoutIds(state.selection, gone);
        patch.cleanupQueue = queueWithout(state.cleanupQueue, gone);
      }
      // While a run is executing or its result is showing, an item vanishing from the scan is that
      // run's own doing (main re-emits the scan without what it removed): not worth a notice.
      const runInProgress = state.sheet !== null && state.sheet.phase !== 'review';
      if (vanishedFromQueue.length > 0 && !runInProgress) {
        noticeSeq += 1;
        patch.notices = [
          ...state.notices,
          { id: noticeSeq, text: `${vanishedFromQueue.length} queued items no longer exist` },
        ];
      }
      return patch;
    });
  },
  applyCleanupResult: (results, action = 'remove') => {
    const gone = new Set<ItemId>(
      results
        .filter(
          (r) =>
            r.status === 'removed' ||
            r.status === 'already_gone' ||
            (r.status === 'partial' && partialMeansGone(r.itemId, action)),
        )
        .map((r) => r.itemId),
    );
    if (gone.size === 0) return;
    set((state) => ({
      selection: withoutIds(state.selection, gone),
      cleanupQueue: queueWithout(state.cleanupQueue, gone),
    }));
  },
}));

/** Standalone form for non-React callers (IPC event handlers). */
export function applyCleanupResult(results: readonly ExecResult[], action?: CleanupAction): void {
  useUiStore.getState().applyCleanupResult(results, action);
}
