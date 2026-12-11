import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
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
import { layoutSunburst, SMALL_SUFFIX, type Arc } from '@lib/sunburst/layout-sunburst';
import { useScanStore } from '../../state/scan-store';
import { useUiStore } from '../../state/ui-store';
import { cx } from '../cx';
import { SunburstShading } from './sunburst-shading';
import styles from './sunburst.module.css';
import { ensureTabStop, focusSegment, SEGMENT_SELECTOR, useRovingFocus } from './use-roving-focus';
import { planZoom, startZoomTween } from './zoom-tween';

const VIEW_SIZE = VIEWBOX_RADIUS * 2;
/**
 * The viewBox is centred on the origin, so d3-shape arc paths (which are centred on 0,0), the
 * shading overlays and the centre label all share one coordinate system.
 */
const VIEW_BOX = `${-VIEWBOX_RADIUS} ${-VIEWBOX_RADIUS} ${VIEW_SIZE} ${VIEW_SIZE}`;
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

type Motion = 'shown' | 'leave';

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
    return { name: id, parentId: id.slice(0, -SMALL_SUFFIX.length) };
  }
  return undefined;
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
  /** True while the zoom animation into this layer runs. */
  animating: boolean;
}

interface Layers {
  layers: Layer[];
  /** Ends a zoom animation: drops every layer older than `id`. */
  finish: (id: number) => void;
}

/**
 * At most two layers are mounted. A zoom (focus change) adds an animating layer on top of the
 * previous top layer; the animation (see zoom-tween.ts) ends with `finish`, which unmounts the
 * old one. An interrupted zoom drops the older layer at once. A layout with the same focus
 * (streaming partial results) replaces the top layer in place without an animation. Under
 * reduced motion a zoom just swaps the layer.
 */
function useLayers(view: View | null): Layers {
  const [layers, setLayers] = useState<Layer[]>(() =>
    view === null ? [] : [{ id: 0, view, animating: false }],
  );
  const shown = useRef<View | null>(view);
  const seq = useRef(0);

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
          ? [{ id: seq.current, view, animating: false }]
          : [...prev.slice(0, -1), { ...top, view }];
      });
      return;
    }

    seq.current += 1;
    const id = seq.current;
    const reduce = prefersReducedMotion();
    setLayers((prev) => {
      const top = prev[prev.length - 1];
      const keep = reduce || top === undefined ? [] : [top];
      return [...keep, { id, view, animating: !reduce }];
    });
  }, [view]);

  const finish = useCallback((id: number) => {
    setLayers((prev) => prev.filter((layer) => layer.id >= id));
  }, []);

  return { layers, finish };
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
  // The wrapper carries `inert` (an SVG element cannot be inert) and, while a zoom animation
  // runs, its opacity; the outgoing layer is inert, so it takes no focus or pointer input until
  // it unmounts.
  return (
    <div
      className={cx(styles.layer, motion === 'leave' && styles.leaving)}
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
 * Disk usage sunburst. Reads the scan result and uiStore.zoomRootId. Clicking a segment that has
 * something inside zooms into it (a leaf does nothing); the centre or the innermost ring zooms
 * out; Escape, Backspace and the "Zoom out" button also zoom out. The segments are buttons with
 * a roving tabindex (see useRovingFocus): one tab stop, arrows move around the rings, Enter
 * zooms and focus follows into the new layer. Key handling is scoped to this container.
 * The chart only writes uiStore.inspectId (the segment under the pointer or focus) for the
 * details panel; it never reads it, so hovering does not re-render the chart.
 */
export function Sunburst(): ReactNode {
  const result = useScanStore((state) => state.result);
  const zoomRootId = useUiStore((state) => state.zoomRootId);
  // The focus the current layout was displayed in; a "<parent>/~small" node merges against it.
  const context = useUiStore((state) => state.zoomContextId);
  const setZoomRootId = useUiStore((state) => state.setZoomRootId);
  const setInspectId = useUiStore((state) => state.setInspectId);

  const laidOut = useLaidOutResult(result);
  const model = useMemo(() => (laidOut === null ? null : buildModel(laidOut)), [laidOut]);
  const focusId = zoomRootId ?? ROOT_ID;
  const view = useMemo(() => makeView(model, focusId, context), [model, focusId, context]);
  const { layers, finish } = useLayers(view);
  const topView = layers[layers.length - 1]?.view ?? null;

  const rootRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const hoveredRef = useRef<Element | null>(null);
  /** What was last written to uiStore.inspectId, so only a change is written. */
  const inspectRef = useRef<string | null>(null);
  /** The segment that should take focus once the layer for the new zoom focus has mounted. */
  const pendingFocus = useRef<string | null>(null);
  /** The last input was a key press: only then does a zoom move focus into the new layer. */
  const keyboardRef = useRef(false);
  const layersRef = useRef(layers);
  const tweenRef = useRef<{ id: number; cancel: () => void } | null>(null);

  const inspect = useCallback(
    (id: string | null) => {
      if (inspectRef.current === id) return;
      inspectRef.current = id;
      setInspectId(id);
    },
    [setInspectId],
  );

  const hideHover = useCallback(() => {
    hoveredRef.current?.classList.remove(styles.hovered ?? '');
    hoveredRef.current = null;
  }, []);

  const clearRing = useCallback(() => {
    for (const ring of rootRef.current?.querySelectorAll('[data-focus-ring]') ?? []) {
      ring.removeAttribute('d');
    }
  }, []);

  /** Focus ring (keyboard focus only) and details panel for the segment that has focus. */
  const showFocus = useCallback(
    (el: Element) => {
      clearRing();
      if (showsFocusRing(el)) {
        for (const ring of el.closest('svg')?.querySelectorAll('[data-focus-ring]') ?? []) {
          ring.setAttribute('d', el.getAttribute('d') ?? '');
        }
      }
      inspect(el.getAttribute('data-arc-id'));
    },
    [clearRing, inspect],
  );

  const onFocusSegment = useCallback(
    (el: Element | null) => {
      if (el !== null) {
        showFocus(el);
        return;
      }
      clearRing();
      if (hoveredRef.current === null) inspect(null);
    },
    [clearRing, inspect, showFocus],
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
      inspectRef.current = null;
      setZoomRootId(target === ROOT_ID ? null : target, focusId);
    },
    [focusId, hideHover, setZoomRootId],
  );

  const zoomOut = useCallback(() => {
    if (model === null || focusId === ROOT_ID) return;
    zoomTo(infoOf(model, focusId)?.parentId ?? ROOT_ID, focusId);
  }, [model, focusId, zoomTo]);

  /** Zooms into a segment unless it is the focus itself (up a level) or a leaf (nothing). */
  const onActivate = useCallback(
    (id: string) => {
      const arc = topView?.byId.get(id);
      if (arc === undefined) return;
      if (arc.depth === 0) zoomOut();
      else if (arc.hasChildren) zoomTo(id, id);
    },
    [topView, zoomOut, zoomTo],
  );

  const roving = useRovingFocus({
    arcs: topView?.arcs ?? NO_ARCS,
    onFocusSegment,
    onActivate,
  });

  useLayoutEffect(() => {
    layersRef.current = layers;
  }, [layers]);

  // Start the zoom animation once the new layer is mounted, before it paints.
  useLayoutEffect(() => {
    const top = layers[layers.length - 1];
    const previous = layers[layers.length - 2];
    const svgs = stageRef.current?.querySelectorAll<SVGSVGElement>('svg[role="group"]');
    const outgoingSvg = svgs?.[svgs.length - 2];
    const incomingSvg = svgs?.[svgs.length - 1];
    if (top === undefined || previous === undefined || !top.animating) return;
    if (outgoingSvg === undefined || incomingSvg === undefined) return;
    if (tweenRef.current?.id === top.id) return;
    tweenRef.current?.cancel();
    const id = top.id;
    const cancel = startZoomTween({
      plan: planZoom(previous.view, top.view),
      outgoingSvg,
      incomingSvg,
      outgoingArcs: previous.view.arcs,
      incomingArcs: top.view.arcs,
      currentIncomingArcs: () =>
        layersRef.current[layersRef.current.length - 1]?.view.arcs ?? NO_ARCS,
      onDone: () => {
        tweenRef.current = null;
        finish(id);
      },
    });
    tweenRef.current = {
      id,
      cancel: () => {
        tweenRef.current = null;
        cancel();
      },
    };
  }, [layers, finish]);

  useEffect(() => {
    return () => {
      tweenRef.current?.cancel();
    };
  }, []);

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
      if (!(target instanceof Element)) return;
      const el = target.closest('[data-arc-id]');
      if (el === null) {
        hideHover();
        inspect(null);
        return;
      }
      if (el !== hoveredRef.current) {
        hideHover();
        hoveredRef.current = el;
        el.classList.add(styles.hovered ?? '');
        inspect(el.getAttribute('data-arc-id'));
      }
    },
    [hideHover, inspect],
  );

  const onPointerLeave = useCallback(() => {
    hideHover();
    inspect(null);
    // A focused segment keeps the panel once the pointer has left.
    const active = document.activeElement;
    const segment = active instanceof Element ? active.closest(SEGMENT_SELECTOR) : null;
    if (segment !== null && rootRef.current?.contains(segment) === true) showFocus(segment);
  }, [hideHover, inspect, showFocus]);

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
      onActivate(el.getAttribute('data-arc-id') ?? ROOT_ID);
    },
    [onActivate, zoomOut],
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
      <div ref={stageRef} className={styles.stage}>
        {layers.map((layer, index) => (
          <SunburstLayer
            key={layer.id}
            view={layer.view}
            motion={index === layers.length - 1 ? 'shown' : 'leave'}
            onPointerMove={onPointerMove}
            onPointerLeave={onPointerLeave}
            onClick={onClick}
          />
        ))}
      </div>
      {focusId === ROOT_ID ? null : (
        <button type="button" className={styles.zoomOut} onClick={zoomOut}>
          Zoom out
        </button>
      )}
    </div>
  );
}
