/**
 * The zoom animation: a geometry tween between two sunburst layouts. Pure helpers plus one
 * imperative runner that rewrites the `d` attribute of the segment paths (and the layer
 * opacity) every animation frame, so React never re-renders during the animation.
 */
import { MAX_RINGS, RING_RADII } from '@lib/sunburst/color';
import { arcPathData, type Arc, type ArcGeometry } from '@lib/sunburst/layout-sunburst';

export const ZOOM_MS = 450;
const TAU = 2 * Math.PI;
/** Zoom in: the old layer is gone by this fraction of the animation. */
const OLD_FADE_END = 0.35;
/** Zoom out: the old layer starts fading here, and the new one is fully in at NEW_FADE_END. */
const OLD_FADE_START = 0.45;
const NEW_FADE_END = 0.6;

/** 'in': the new focus was a segment of the old view. 'out': the old focus is one of the new. */
export type ZoomKind = 'in' | 'out' | 'fade';

/** The wedge a focus occupies in the other view: its angles and ring. */
export interface Wedge {
  startAngle: number;
  endAngle: number;
  depth: number;
}

export interface ZoomPlan {
  kind: ZoomKind;
  wedge: Wedge | null;
}

export interface PlanView {
  focusId: string;
  byId: ReadonlyMap<string, Arc>;
}

/** Cubic ease-in-out on [0, 1]. */
export function easeInOut(t: number): number {
  return t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2;
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

export function geometryOf(arc: Arc): ArcGeometry {
  return {
    startAngle: arc.startAngle,
    endAngle: arc.endAngle,
    innerRadius: arc.innerRadius,
    outerRadius: arc.outerRadius,
  };
}

/**
 * Where `arc` of a layout sits when that whole layout is squeezed into `wedge`: same relative
 * angles inside the wedge, rings shifted outward by the wedge's depth. Rings past the outer one
 * collapse onto its outer edge (zero width), so nothing is ever drawn beyond the chart.
 */
export function squeezeInto(arc: Arc, wedge: Wedge): ArcGeometry {
  const span = wedge.endAngle - wedge.startAngle;
  const last = RING_RADII[MAX_RINGS - 1];
  const ring = RING_RADII[wedge.depth + arc.depth];
  const edge = last?.outer ?? 0;
  return {
    startAngle: wedge.startAngle + (arc.startAngle / TAU) * span,
    endAngle: wedge.startAngle + (arc.endAngle / TAU) * span,
    innerRadius: ring?.inner ?? edge,
    outerRadius: ring?.outer ?? edge,
  };
}

export function lerpGeometry(a: ArcGeometry, b: ArcGeometry, t: number): ArcGeometry {
  return {
    startAngle: lerp(a.startAngle, b.startAngle, t),
    endAngle: lerp(a.endAngle, b.endAngle, t),
    innerRadius: lerp(a.innerRadius, b.innerRadius, t),
    outerRadius: lerp(a.outerRadius, b.outerRadius, t),
  };
}

/** Decides how to animate from the `outgoing` layout to the `incoming` one. */
export function planZoom(outgoing: PlanView, incoming: PlanView): ZoomPlan {
  const clicked = outgoing.byId.get(incoming.focusId);
  if (clicked !== undefined && clicked.depth > 0) {
    return { kind: 'in', wedge: clicked };
  }
  const left = incoming.byId.get(outgoing.focusId);
  if (left !== undefined && left.depth > 0) return { kind: 'out', wedge: left };
  return { kind: 'fade', wedge: null };
}

interface Track {
  el: Element;
  from: ArcGeometry;
  to: ArcGeometry;
}

export interface ZoomTweenSpec {
  plan: ZoomPlan;
  outgoingSvg: SVGSVGElement;
  incomingSvg: SVGSVGElement;
  outgoingArcs: readonly Arc[];
  incomingArcs: readonly Arc[];
  /** The incoming layer's arcs as they are now (a streamed relayout may have replaced them). */
  currentIncomingArcs: () => readonly Arc[];
  onDone: () => void;
}

function pathsById(svg: SVGSVGElement): Map<string, Element> {
  const out = new Map<string, Element>();
  for (const el of svg.querySelectorAll('path[data-arc-id]')) {
    out.set(el.getAttribute('data-arc-id') ?? '', el);
  }
  return out;
}

function setOpacity(svg: SVGSVGElement, value: number | null): void {
  const layer = svg.parentElement;
  if (layer === null) return;
  if (value === null) layer.style.removeProperty('opacity');
  else layer.style.setProperty('opacity', value.toFixed(3));
}

function tracksFor(
  svg: SVGSVGElement,
  arcs: readonly Arc[],
  toOf: (arc: Arc) => Track['to'],
  fromOf: (arc: Arc) => Track['from'],
): Track[] {
  const paths = pathsById(svg);
  const tracks: Track[] = [];
  for (const arc of arcs) {
    const el = paths.get(arc.id);
    if (el !== undefined) tracks.push({ el, from: fromOf(arc), to: toOf(arc) });
  }
  return tracks;
}

/**
 * Runs the tween and returns `cancel`, which stops it and snaps the incoming layer to its final
 * state. `onDone` runs once, after the last frame (not after a cancel). Frame 0 is applied
 * synchronously, so call this before the browser paints the new layer.
 */
export function startZoomTween(spec: ZoomTweenSpec): () => void {
  const { plan, outgoingSvg, incomingSvg } = spec;
  const { wedge } = plan;
  let tracks: Track[] = [];
  if (plan.kind === 'in' && wedge !== null) {
    tracks = tracksFor(incomingSvg, spec.incomingArcs, geometryOf, (arc) =>
      squeezeInto(arc, wedge),
    );
  } else if (plan.kind === 'out' && wedge !== null) {
    tracks = tracksFor(
      outgoingSvg,
      spec.outgoingArcs,
      (arc) => squeezeInto(arc, wedge),
      geometryOf,
    );
  }

  const apply = (t: number): void => {
    const e = easeInOut(t);
    for (const track of tracks) {
      track.el.setAttribute('d', arcPathData(lerpGeometry(track.from, track.to, e)));
    }
    if (plan.kind === 'in') {
      setOpacity(outgoingSvg, clamp01(1 - t / OLD_FADE_END));
      setOpacity(incomingSvg, 1);
    } else if (plan.kind === 'out') {
      setOpacity(outgoingSvg, clamp01(1 - (t - OLD_FADE_START) / (1 - OLD_FADE_START)));
      setOpacity(incomingSvg, clamp01(t / NEW_FADE_END));
    } else {
      setOpacity(outgoingSvg, 1 - t);
      setOpacity(incomingSvg, t);
    }
  };

  const snapIncoming = (): void => {
    const arcs = new Map(spec.currentIncomingArcs().map((arc) => [arc.id, arc] as const));
    for (const [id, el] of pathsById(incomingSvg)) {
      const arc = arcs.get(id);
      if (arc !== undefined) el.setAttribute('d', arc.d);
    }
    setOpacity(incomingSvg, null);
  };

  let frame: number | null = null;
  let start: number | null = null;
  let live = true;
  const step = (now: number): void => {
    frame = null;
    start ??= now;
    const t = clamp01((now - start) / ZOOM_MS);
    if (t >= 1) {
      live = false;
      snapIncoming();
      spec.onDone();
      return;
    }
    apply(t);
    frame = requestAnimationFrame(step);
  };

  apply(0);
  frame = requestAnimationFrame(step);

  return () => {
    if (!live) return;
    live = false;
    if (frame !== null) cancelAnimationFrame(frame);
    snapIncoming();
  };
}
