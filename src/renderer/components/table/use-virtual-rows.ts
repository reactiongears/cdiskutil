import { useCallback, useRef, type Ref, type RefObject } from 'react';
import { observeElementRect, useVirtualizer } from '@tanstack/react-virtual';
import styles from './virtual-rows.module.css';

/** Tables with this many body rows or fewer render every row. */
export const VIRTUALIZE_ABOVE = 200;

/** Row height used until a row has been measured, in px. */
const ESTIMATED_ROW_HEIGHT = 64;
const OVERSCAN_ROWS = 8;
/** First-paint viewport, replaced by the scroller's measured size once it is mounted. */
const INITIAL_RECT = { width: 1024, height: 640 } as const;

/** Attributes a virtualized body row carries; empty when the table is not virtualized. */
export interface VirtualRowAttrs {
  'aria-rowindex'?: number;
  'data-index'?: number;
  ref?: Ref<HTMLTableRowElement>;
}

export interface VirtualRows {
  virtualized: boolean;
  /** Scroll container; attach to the element that wraps the table. */
  scrollRef: RefObject<HTMLDivElement | null>;
  /** Class names the scroll container needs (empty when not virtualized). */
  wrapClassName: string | undefined;
  /** Class name for the `<thead>`: pins the header while the body scrolls. */
  headClassName: string | undefined;
  /** `aria-rowcount` for the `<table>`: body rows plus the header row. */
  ariaRowCount: number | undefined;
  /** Indexes into the row list that are in (or near) view. All of them when not virtualized. */
  indexes: readonly number[];
  topPad: number;
  bottomPad: number;
  /** Attributes for the body row at `index`. */
  rowAttrs: (index: number) => VirtualRowAttrs;
}

/**
 * Windowing for a table body. At `VIRTUALIZE_ABOVE` rows or fewer every row is rendered; above
 * it only the rows near the viewport are, with spacer rows standing in for the rest.
 * `getKey` should be stable per row so measured heights follow rows through a re-sort.
 */
export function useVirtualRows(count: number, getKey: (index: number) => string): VirtualRows {
  const virtualized = count > VIRTUALIZE_ABOVE;
  const scrollRef = useRef<HTMLDivElement>(null);
  const virtualizer = useVirtualizer({
    count,
    enabled: virtualized,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ESTIMATED_ROW_HEIGHT,
    getItemKey: getKey,
    overscan: OVERSCAN_ROWS,
    initialRect: INITIAL_RECT,
    // A scroller with no layout (jsdom, a hidden screen) reports 0x0: keep the last known size
    // instead of windowing down to nothing.
    observeElementRect: (instance, cb) =>
      observeElementRect(instance, (rect) => {
        if (rect.height > 0) cb(rect);
      }),
    // Where nothing is laid out (jsdom) a zero height means "unmeasured", not "empty".
    measureElement: (element) => {
      const height = Math.round(element.getBoundingClientRect().height);
      return height > 0 ? height : ESTIMATED_ROW_HEIGHT;
    },
  });
  const measure = virtualizer.measureElement;
  const rowAttrs = useCallback(
    (index: number): VirtualRowAttrs => ({
      'aria-rowindex': index + 2,
      'data-index': index,
      ref: measure,
    }),
    [measure],
  );

  if (!virtualized) {
    return {
      virtualized,
      scrollRef,
      wrapClassName: undefined,
      headClassName: undefined,
      ariaRowCount: undefined,
      indexes: Array.from({ length: count }, (_, index) => index),
      topPad: 0,
      bottomPad: 0,
      rowAttrs: () => ({}),
    };
  }

  const items = virtualizer.getVirtualItems();
  const first = items[0];
  const last = items[items.length - 1];
  return {
    virtualized,
    scrollRef,
    wrapClassName: styles.scroller,
    headClassName: styles.head,
    ariaRowCount: count + 1,
    indexes: items.map((item) => item.index),
    topPad: first ? first.start : 0,
    bottomPad: last ? Math.max(0, virtualizer.getTotalSize() - last.end) : 0,
    rowAttrs,
  };
}
