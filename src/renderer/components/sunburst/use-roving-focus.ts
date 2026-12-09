import { useCallback, type FocusEvent, type KeyboardEvent } from 'react';

/** Every focusable sunburst segment carries this attribute (its arc id). */
export const SEGMENT_SELECTOR = '[data-arc-id]';

const NAV_KEYS: ReadonlySet<string> = new Set(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown']);
const ACTIVATE_KEYS: ReadonlySet<string> = new Set(['Enter', ' ']);

/** The part of an Arc that keyboard navigation needs. */
export interface RovingArc {
  id: string;
  parentId: string | null;
  depth: number;
  startAngle: number;
}

function byAngle(a: RovingArc, b: RovingArc): number {
  return a.startAngle - b.startAngle;
}

/**
 * The arc that an arrow key moves to from `currentId`, or null when it stays put.
 * Left/right walk the same ring in angular order and wrap around; up goes to the parent;
 * down goes to the first child (the child that starts first around the circle).
 */
export function neighbourId(
  arcs: readonly RovingArc[],
  currentId: string,
  key: string,
): string | null {
  const current = arcs.find((arc) => arc.id === currentId);
  if (current === undefined) return null;
  switch (key) {
    case 'ArrowRight':
    case 'ArrowLeft': {
      const ring = arcs.filter((arc) => arc.depth === current.depth).sort(byAngle);
      if (ring.length < 2) return null;
      const at = ring.findIndex((arc) => arc.id === currentId);
      const step = key === 'ArrowRight' ? 1 : -1;
      return ring[(at + step + ring.length) % ring.length]?.id ?? null;
    }
    case 'ArrowUp':
      return current.parentId !== null && arcs.some((arc) => arc.id === current.parentId)
        ? current.parentId
        : null;
    case 'ArrowDown':
      return arcs.filter((arc) => arc.parentId === currentId).sort(byAngle)[0]?.id ?? null;
    default:
      return null;
  }
}

function segmentOf(target: EventTarget | null): Element | null {
  return target instanceof Element ? target.closest(SEGMENT_SELECTOR) : null;
}

function findSegment(layer: Element, id: string): Element | null {
  // Compared as strings: arc ids contain paths, so they are never spliced into a selector.
  for (const el of layer.querySelectorAll(SEGMENT_SELECTOR)) {
    if (el.getAttribute('data-arc-id') === id) return el;
  }
  return null;
}

/** Moves focus to the segment `id` inside `layer`. Returns false when there is no such segment. */
export function focusSegment(layer: Element, id: string): boolean {
  const el = findSegment(layer, id);
  if (!(el instanceof SVGElement || el instanceof HTMLElement)) return false;
  el.focus({ preventScroll: true });
  return true;
}

/** Makes `segment` the layer's only tab stop. */
function setTabStop(layer: Element, segment: Element): void {
  for (const el of layer.querySelectorAll(`${SEGMENT_SELECTOR}[tabindex="0"]`)) {
    if (el !== segment) el.setAttribute('tabindex', '-1');
  }
  segment.setAttribute('tabindex', '0');
}

/**
 * Keeps exactly one tab stop in `layer`: when none of its segments has tabindex 0 (the old tab
 * stop was re-laid out away), the centre ring takes it.
 */
export function ensureTabStop(layer: Element): void {
  if (layer.querySelector(`${SEGMENT_SELECTOR}[tabindex="0"]`) !== null) return;
  const centre = layer.querySelector(`${SEGMENT_SELECTOR}[data-depth="0"]`);
  if (centre !== null) centre.setAttribute('tabindex', '0');
}

export interface RovingOptions {
  /** Arcs of the layer that is on top; the only layer that takes keyboard focus. */
  arcs: readonly RovingArc[];
  /** A segment received focus (an element) or focus left the chart (null). */
  onFocusSegment: (segment: Element | null) => void;
  /** Enter or Space on a segment. */
  onActivate: (id: string) => void;
}

export interface RovingHandlers {
  onKeyDown: (event: KeyboardEvent<HTMLElement>) => void;
  onFocus: (event: FocusEvent<HTMLElement>) => void;
  onBlur: (event: FocusEvent<HTMLElement>) => void;
}

/**
 * Roving tabindex for the sunburst segments, attached to the chart's container. The tab stop and
 * the focus are moved through the DOM only (tabindex attributes, element.focus()), so moving
 * focus never re-renders React. Arrow keys follow neighbourId; Enter and Space activate.
 */
export function useRovingFocus({
  arcs,
  onFocusSegment,
  onActivate,
}: RovingOptions): RovingHandlers {
  const onKeyDown = useCallback(
    (event: KeyboardEvent<HTMLElement>) => {
      const segment = segmentOf(event.target);
      const id = segment?.getAttribute('data-arc-id') ?? null;
      if (segment === null || id === null) return;
      if (ACTIVATE_KEYS.has(event.key)) {
        event.preventDefault();
        onActivate(id);
        return;
      }
      if (!NAV_KEYS.has(event.key)) return;
      event.preventDefault();
      const next = neighbourId(arcs, id, event.key);
      const layer = segment.closest('svg');
      if (next !== null && layer !== null) focusSegment(layer, next);
    },
    [arcs, onActivate],
  );

  const onFocus = useCallback(
    (event: FocusEvent<HTMLElement>) => {
      const segment = segmentOf(event.target);
      if (segment === null) return;
      const layer = segment.closest('svg');
      if (layer !== null) setTabStop(layer, segment);
      onFocusSegment(segment);
    },
    [onFocusSegment],
  );

  const onBlur = useCallback(
    (event: FocusEvent<HTMLElement>) => {
      if (segmentOf(event.relatedTarget) === null) onFocusSegment(null);
    },
    [onFocusSegment],
  );

  return { onKeyDown, onFocus, onBlur };
}
