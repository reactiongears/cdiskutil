import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import type { SafetyEvaluation, ScanResult } from '@shared/contracts';
import { formatBytes } from '@lib/format/format';
import { buildHierarchy, ROOT_ID, type HierarchyNode } from '@lib/sunburst/build-hierarchy';
import { INNER_RADIUS, VIEWBOX_RADIUS } from '@lib/sunburst/color';
import { layoutSunburst, SMALL_NAME, SMALL_SUFFIX, type Arc } from '@lib/sunburst/layout-sunburst';
import { useScanStore } from '../../state/scan-store';
import { useUiStore } from '../../state/ui-store';
import { cx } from '../cx';
import { SunburstShading } from './sunburst-shading';
import { SunburstTooltip, tooltipModel, writeTooltip } from './sunburst-tooltip';
import styles from './sunburst.module.css';
import { ensureTabStop, focusSegment, SEGMENT_SELECTOR, useRovingFocus } from './use-roving-focus';

/** Crossfade length between two layouts (opacity only). */
const CROSSFADE_MS = 250;
const TOOLTIP_OFFSET_PX = 14;
const VIEW_SIZE = VIEWBOX_RADIUS * 2;
/**
 * The viewBox is centred on the origin, so d3-shape arc paths (which are centred on 0,0), the
 * shading overlays and the centre label all share one coordinate system.
 */
const VIEW_BOX = `${-VIEWBOX_RADIUS} ${-VIEWBOX_RADIUS} ${VIEW_SIZE} ${VIEW_SIZE}`;
/** Guard for the ancestor walk; the hierarchy is only a few levels deep. */
const MAX_PATH_DEPTH = 32;
const ZOOM_OUT_KEYS: ReadonlySet<string> = new Set(['Escape', 'Backspace']);
const NO_ARCS: readonly Arc[] = [];

interface NodeInfo {
  name: string;
  parentId: string | null;
}

/** The hierarchy for one scan result, with a name index for paths and the item safety. */
interface Model {
  hierarchy: HierarchyNode;
  nodes: ReadonlyMap<string, NodeInfo>;
  safety: ReadonlyMap<string, SafetyEvaluation>;
}

/** One layout: what the segments, centre label and aria summary show. */
interface View {
  focusId: string;
  arcs: readonly Arc[];
  byId: ReadonlyMap<string, Arc>;
  safety: ReadonlyMap<string, SafetyEvaluation>;
  centerText: string;
  label: string;
}

type Motion = 'shown' | 'enter' | 'leave';

function indexNodes(root: HierarchyNode): Map<string, NodeInfo> {
  const out = new Map<string, NodeInfo>();
  const visit = (node: HierarchyNode, parentId: string | null): void => {
    out.set(node.id, { name: node.name, parentId });
    for (const child of node.children ?? []) visit(child, node.id);
  };
  visit(root, null);
  return out;
}

function buildModel(result: ScanResult): Model {
  const hierarchy = buildHierarchy(result);
  const safety = new Map<string, SafetyEvaluation>();
  for (const item of result.worktrees) safety.set(item.itemId, item.safety);
  for (const item of result.dockerItems) safety.set(item.itemId, item.safety);
  return { hierarchy, nodes: indexNodes(hierarchy), safety };
}

/** Name and parent of a node. A "<parent>/~small" id resolves to the merged node's parent. */
function infoOf(model: Model, id: string): NodeInfo | undefined {
  const known = model.nodes.get(id);
  if (known !== undefined) return known;
  if (id.endsWith(SMALL_SUFFIX)) {
    return { name: SMALL_NAME, parentId: id.slice(0, -SMALL_SUFFIX.length) };
  }
  return undefined;
}

/** Human path from the root down to the node, e.g. "Disk usage / Worktrees / repo / branch". */
function pathOf(model: Model, id: string, fallback: string): string {
  const names: string[] = [];
  let cursor: string | null = id;
  while (cursor !== null && names.length < MAX_PATH_DEPTH) {
    const info = infoOf(model, cursor);
    if (info === undefined) break;
    names.unshift(info.name);
    cursor = info.parentId;
  }
  return names.length > 0 ? names.join(' / ') : fallback;
}

/** Accessible name of a segment: its name, size and (for a scanned item) its verdict. */
function segmentLabel(arc: Arc, safety: ReadonlyMap<string, SafetyEvaluation>): string {
  const parts = [arc.name, formatBytes(arc.sizeBytes)];
  const evaluation = arc.itemId === undefined ? undefined : safety.get(arc.itemId);
  if (evaluation !== undefined) parts.push(`Verdict: ${evaluation.verdict}`);
  return parts.join(', ');
}

/** Whether the browser would draw a focus ring for `el` (keyboard focus, not a mouse click). */
function showsFocusRing(el: Element): boolean {
  try {
    return el.matches(':focus-visible');
  } catch {
    return true;
  }
}

/** The newest (top) layer's svg, the only one that takes keyboard focus. */
function topLayerSvg(root: HTMLElement): SVGSVGElement | null {
  const svgs = root.querySelectorAll<SVGSVGElement>('svg[role="group"]');
  return svgs[svgs.length - 1] ?? null;
}

/** Lays out `focusId`. `context` is the focus the merged node was displayed in (see handleZoom). */
function makeView(model: Model | null, focusId: string, context: string | null): View | null {
  if (model === null) return null;
  const arcs = layoutSunburst(
    model.hierarchy,
    focusId,
    context === null ? undefined : { contextId: context },
  );
  const byId = new Map(arcs.map((arc) => [arc.id, arc] as const));
  const focus = arcs.find((arc) => arc.depth === 0);
  const centerText = focus === undefined ? '—' : formatBytes(focus.sizeBytes);
  const label =
    focus === undefined
      ? 'Disk usage map: nothing to show yet'
      : `Disk usage map: ${centerText} in ${focus.name}, ${arcs.length} segments`;
  return { focusId, arcs, byId, safety: model.safety, centerText, label };
}

/**
 * Keeps at most one layout per animation frame while scan partial results stream in. A result
 * that arrives while a frame is pending is picked up by that frame.
 */
function useLaidOutResult(result: ScanResult | null): ScanResult | null {
  const [laidOut, setLaidOut] = useState<ScanResult | null>(result);
  const latest = useRef<ScanResult | null>(result);
  const frame = useRef<number | null>(null);

  useEffect(() => {
    latest.current = result;
    if (result === laidOut || frame.current !== null) return;
    frame.current = requestAnimationFrame(() => {
      frame.current = null;
      setLaidOut(latest.current);
    });
  }, [result, laidOut]);

  useEffect(() => {
    return () => {
      if (frame.current !== null) cancelAnimationFrame(frame.current);
    };
  }, []);

  return laidOut;
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

interface Layer {
  id: number;
  view: View;
  /** True while a zoom crossfade is running for this layer. */
  fading: boolean;
}

/**
 * At most two layers are mounted. A zoom (focus change) adds a fading-in layer and the previous
 * top layer fades out; it unmounts CROSSFADE_MS later. An interrupted zoom drops the older
 * layer at once. A layout with the same focus (streaming partial results) replaces the top
 * layer in place without a transition.
 */
function useLayers(view: View | null): Layer[] {
  const [layers, setLayers] = useState<Layer[]>(() =>
    view === null ? [] : [{ id: 0, view, fading: false }],
  );
  const shown = useRef<View | null>(view);
  const seq = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    const previous = shown.current;
    if (view === previous) return;
    shown.current = view;

    if (view === null) {
      setLayers([]);
      return;
    }

    if (previous !== null && previous.focusId === view.focusId) {
      setLayers((prev) => {
        const top = prev[prev.length - 1];
        return top === undefined
          ? [{ id: seq.current, view, fading: false }]
          : [...prev.slice(0, -1), { ...top, view }];
      });
      return;
    }

    seq.current += 1;
    const id = seq.current;
    const reduce = prefersReducedMotion();
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;

    setLayers((prev) => {
      const top = prev[prev.length - 1];
      const keep = reduce || top === undefined ? [] : [top];
      return [...keep, { id, view, fading: !reduce }];
    });

    if (!reduce) {
      timer.current = setTimeout(() => {
        timer.current = null;
        setLayers((prev) => prev.filter((layer) => layer.id >= id));
      }, CROSSFADE_MS);
    }
  }, [view]);

  useEffect(() => {
    return () => {
      if (timer.current !== null) clearTimeout(timer.current);
    };
  }, []);

  return layers;
}

/** Segment paths. Memoised on the arcs, and hover never reaches it (hover is a class, not state). */
const SunburstSegments = memo(function SunburstSegments({
  arcs,
  safety,
}: {
  arcs: readonly Arc[];
  safety: ReadonlyMap<string, SafetyEvaluation>;
}): ReactNode {
  // The centre ring is the initial tab stop; useRovingFocus moves the tab stop through the DOM.
  return (
    <g>
      {arcs.map((arc) => (
        <path
          key={arc.id}
          d={arc.d}
          fill={arc.fill}
          className={styles.segment}
          role="button"
          tabIndex={arc.depth === 0 ? 0 : -1}
          aria-label={segmentLabel(arc, safety)}
          data-arc-id={arc.id}
          data-depth={arc.depth}
        />
      ))}
    </g>
  );
});

interface LayerProps {
  view: View;
  motion: Motion;
  onPointerMove: (event: ReactPointerEvent<SVGSVGElement>) => void;
  onPointerLeave: () => void;
  onClick: (event: ReactMouseEvent<SVGSVGElement>) => void;
}

function SunburstLayer({
  view,
  motion,
  onPointerMove,
  onPointerLeave,
  onClick,
}: LayerProps): ReactNode {
  // The wrapper carries the crossfade classes and `inert` (an SVG element cannot be inert); the
  // outgoing layer is inert, so it takes no focus or pointer input until it unmounts.
  return (
    <div
      className={cx(
        styles.layer,
        motion === 'enter' && styles.fadeIn,
        motion === 'leave' && styles.fadeOut,
      )}
      inert={motion === 'leave'}
    >
      <svg
        viewBox={VIEW_BOX}
        role="group"
        aria-label={view.label}
        aria-hidden={motion === 'leave' || undefined}
        className={styles.svg}
        onPointerMove={onPointerMove}
        onPointerLeave={onPointerLeave}
        onClick={onClick}
      >
        <SunburstSegments arcs={view.arcs} safety={view.safety} />
        <SunburstShading />
        {/* The focus ring is drawn on top of every segment; its path data is set on focus. */}
        <path data-focus-ring="true" className={styles.focusRingOuter} />
        <path data-focus-ring="true" className={styles.focusRingInner} />
        <g data-center="true" className={styles.center}>
          <circle cx={0} cy={0} r={INNER_RADIUS} fill="#16171C" />
          <text
            x={0}
            y={8}
            textAnchor="middle"
            fill="#FFFFFF"
            fontFamily="Inter, sans-serif"
            fontSize={24}
            fontWeight={600}
          >
            {view.centerText}
          </text>
        </g>
      </svg>
    </div>
  );
}

/**
 * Disk usage sunburst. Reads the scan result and uiStore.zoomRootId. Clicking a segment zooms
 * into it; the centre or the innermost ring zooms out; Escape, Backspace and the "Zoom out"
 * button also zoom out. The segments are buttons with a roving tabindex (see useRovingFocus):
 * one tab stop, arrows move around the rings, Enter zooms and focus follows into the new layer.
 * Key handling is scoped to this container.
 */
export function Sunburst(): ReactNode {
  const result = useScanStore((state) => state.result);
  const zoomRootId = useUiStore((state) => state.zoomRootId);
  const setZoomRootId = useUiStore((state) => state.setZoomRootId);

  // The focus the current layout was displayed in; a "<parent>/~small" node merges against it.
  const [context, setContext] = useState<string | null>(null);
  const laidOut = useLaidOutResult(result);
  const model = useMemo(() => (laidOut === null ? null : buildModel(laidOut)), [laidOut]);
  const focusId = zoomRootId ?? ROOT_ID;
  const view = useMemo(() => makeView(model, focusId, context), [model, focusId, context]);
  const layers = useLayers(view);
  const topView = layers[layers.length - 1]?.view ?? null;

  const rootRef = useRef<HTMLDivElement>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const hoveredRef = useRef<Element | null>(null);
  /** The segment that should take focus once the layer for the new zoom focus has mounted. */
  const pendingFocus = useRef<string | null>(null);
  /** The last input was a key press: only then does a zoom move focus into the new layer. */
  const keyboardRef = useRef(false);

  const hideHover = useCallback(() => {
    hoveredRef.current?.classList.remove(styles.hovered ?? '');
    hoveredRef.current = null;
    tipRef.current?.classList.remove(styles.tooltipVisible ?? '');
  }, []);

  /** Writes the tooltip for a segment element and shows it; returns the tooltip, or null. */
  const fillTip = useCallback(
    (el: Element): HTMLDivElement | null => {
      const tip = tipRef.current;
      const arc = view?.byId.get(el.getAttribute('data-arc-id') ?? '');
      if (tip === null || model === null || arc === undefined) return null;
      const safety = arc.itemId === undefined ? undefined : model.safety.get(arc.itemId);
      writeTooltip(tip, tooltipModel(pathOf(model, arc.id, arc.name), arc.sizeBytes, safety));
      tip.classList.add(styles.tooltipVisible ?? '');
      return tip;
    },
    [model, view],
  );

  const placeTip = useCallback((tip: HTMLElement, clientX: number, clientY: number) => {
    const box = rootRef.current?.getBoundingClientRect();
    tip.style.setProperty('left', `${clientX - (box?.left ?? 0) + TOOLTIP_OFFSET_PX}px`);
    tip.style.setProperty('top', `${clientY - (box?.top ?? 0) + TOOLTIP_OFFSET_PX}px`);
  }, []);

  const clearRing = useCallback(() => {
    for (const ring of rootRef.current?.querySelectorAll('[data-focus-ring]') ?? []) {
      ring.removeAttribute('d');
    }
  }, []);

  /** Tooltip and focus ring for the segment that has focus (keyboard focus only for the ring). */
  const showFocus = useCallback(
    (el: Element) => {
      clearRing();
      if (showsFocusRing(el)) {
        for (const ring of el.closest('svg')?.querySelectorAll('[data-focus-ring]') ?? []) {
          ring.setAttribute('d', el.getAttribute('d') ?? '');
        }
      }
      const tip = fillTip(el);
      if (tip === null) return;
      const rect = el.getBoundingClientRect();
      placeTip(tip, rect.left + rect.width / 2, rect.top + rect.height / 2);
    },
    [clearRing, fillTip, placeTip],
  );

  const onFocusSegment = useCallback(
    (el: Element | null) => {
      if (el !== null) {
        showFocus(el);
        return;
      }
      clearRing();
      if (hoveredRef.current === null)
        tipRef.current?.classList.remove(styles.tooltipVisible ?? '');
    },
    [clearRing, showFocus],
  );

  const zoomTo = useCallback(
    (target: string, landOn: string) => {
      // Focus follows a keyboard (or focused-segment) zoom into the new layer.
      const active = document.activeElement;
      const inChart =
        keyboardRef.current &&
        active instanceof Element &&
        rootRef.current?.contains(active) === true &&
        active.closest(SEGMENT_SELECTOR) !== null;
      pendingFocus.current = inChart ? landOn : null;
      hideHover();
      setContext(focusId);
      setZoomRootId(target === ROOT_ID ? null : target);
    },
    [focusId, hideHover, setZoomRootId],
  );

  const zoomOut = useCallback(() => {
    if (model === null || focusId === ROOT_ID) return;
    zoomTo(infoOf(model, focusId)?.parentId ?? ROOT_ID, focusId);
  }, [model, focusId, zoomTo]);

  const onActivate = useCallback(
    (id: string) => {
      if (topView?.byId.get(id)?.depth === 0) zoomOut();
      else zoomTo(id, id);
    },
    [topView, zoomOut, zoomTo],
  );

  const roving = useRovingFocus({
    arcs: topView?.arcs ?? NO_ARCS,
    onFocusSegment,
    onActivate,
  });

  // Once the layer for the new focus is mounted, move focus into it (the zoomed-to segment, or
  // the segment we came out of); the outgoing layer is inert. Also keeps one tab stop per layer.
  useEffect(() => {
    const root = rootRef.current;
    const layer = root === null ? null : topLayerSvg(root);
    if (layer === null) return;
    const want = pendingFocus.current;
    if (want !== null && topView?.focusId === focusId) {
      pendingFocus.current = null;
      if (!focusSegment(layer, want)) focusSegment(layer, focusId);
    }
    ensureTabStop(layer);
  }, [layers, topView, focusId]);

  const onPointerMove = useCallback(
    (event: ReactPointerEvent<SVGSVGElement>) => {
      const target = event.target;
      const tip = tipRef.current;
      if (!(target instanceof Element) || tip === null) return;
      const el = target.closest('[data-arc-id]');
      if (el === null) {
        hideHover();
        return;
      }
      if (el !== hoveredRef.current) {
        hideHover();
        hoveredRef.current = el;
        el.classList.add(styles.hovered ?? '');
        fillTip(el);
      }
      placeTip(tip, event.clientX, event.clientY);
    },
    [fillTip, hideHover, placeTip],
  );

  const onPointerLeave = useCallback(() => {
    hideHover();
    // A focused segment keeps its tooltip once the pointer has left.
    const active = document.activeElement;
    const segment = active instanceof Element ? active.closest(SEGMENT_SELECTOR) : null;
    if (segment !== null && rootRef.current?.contains(segment) === true) showFocus(segment);
  }, [hideHover, showFocus]);

  const onClick = useCallback(
    (event: ReactMouseEvent<SVGSVGElement>) => {
      keyboardRef.current = false;
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (target.closest('[data-center]') !== null) {
        zoomOut();
        return;
      }
      const el = target.closest('[data-arc-id]');
      if (el === null) return;
      // The innermost ring is the focus itself: clicking it goes up a level.
      if (el.getAttribute('data-depth') === '0') {
        zoomOut();
        return;
      }
      const id = el.getAttribute('data-arc-id') ?? ROOT_ID;
      zoomTo(id, id);
    },
    [zoomOut, zoomTo],
  );

  const onKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      keyboardRef.current = true;
      roving.onKeyDown(event);
      if (event.defaultPrevented || !ZOOM_OUT_KEYS.has(event.key)) return;
      event.preventDefault();
      zoomOut();
    },
    [roving, zoomOut],
  );

  const onFocus = roving.onFocus;
  const onBlur = roving.onBlur;

  return (
    <div
      ref={rootRef}
      className={styles.root}
      role="region"
      aria-label="Disk usage map"
      tabIndex={-1}
      onKeyDown={onKeyDown}
      onFocus={onFocus}
      onBlur={onBlur}
    >
      {view === null ? <p className={styles.empty}>No disk usage to show yet.</p> : null}
      <div className={styles.stage}>
        {layers.map((layer, index) => {
          const top = index === layers.length - 1;
          const motion: Motion = !top ? 'leave' : layer.fading ? 'enter' : 'shown';
          return (
            <SunburstLayer
              key={layer.id}
              view={layer.view}
              motion={motion}
              onPointerMove={onPointerMove}
              onPointerLeave={onPointerLeave}
              onClick={onClick}
            />
          );
        })}
      </div>
      <SunburstTooltip ref={tipRef} />
      {focusId === ROOT_ID ? null : (
        <button type="button" className={styles.zoomOut} onClick={zoomOut}>
          Zoom out
        </button>
      )}
    </div>
  );
}
