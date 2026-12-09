/**
 * Sunburst geometry constants (ring radii, gradient stop offsets) and the arc colour formula.
 * Pure functions, no I/O.
 */

/** Radius of the SVG viewBox the sunburst is drawn in (viewBox is 600 x 600, centred). */
export const VIEWBOX_RADIUS = 300;
/** Radius of the empty centre hole; ring 0 starts here. */
export const INNER_RADIUS = 64;
/** Width of ring 0; ring d is RING_BASE_WIDTH * RING_DECAY^d wide. */
export const RING_BASE_WIDTH = 44;
export const RING_DECAY = 0.78;
/** Radial gap between adjacent rings. */
export const RING_GAP = 3;
/** Hard cap on rendered rings (depths 0..MAX_RINGS-1). */
export const MAX_RINGS = 6;

export interface RingRadii {
  inner: number;
  outer: number;
}

export function ringWidth(depth: number): number {
  return RING_BASE_WIDTH * RING_DECAY ** depth;
}

/** Inner and outer radius of the ring at `depth`: inner = hole + sum of (width + gap) of earlier rings. */
export function ringRadii(depth: number): RingRadii {
  let inner = INNER_RADIUS;
  for (let k = 0; k < depth; k += 1) inner += ringWidth(k) + RING_GAP;
  return { inner, outer: inner + ringWidth(depth) };
}

export const RING_RADII: readonly RingRadii[] = Array.from({ length: MAX_RINGS }, (_, d) =>
  ringRadii(d),
);

/** Radius `r` of the shading radialGradient: the outer edge of the last ring (stop offset 1). */
export const GRADIENT_RADIUS: number = RING_RADII[MAX_RINGS - 1]!.outer;

export interface RingGradientStop {
  ring: number;
  /** Ring inner radius divided by GRADIENT_RADIUS. */
  innerOffset: number;
  /** Ring outer radius divided by GRADIENT_RADIUS. */
  outerOffset: number;
}

/** Per-ring gradient stop offsets: ring radius divided by the gradient radius. */
export const RING_GRADIENT_STOPS: readonly RingGradientStop[] = RING_RADII.map((r, ring) => ({
  ring,
  innerOffset: r.inner / GRADIENT_RADIUS,
  outerOffset: r.outer / GRADIENT_RADIUS,
}));

export const COLOR_SATURATION = 88;
export const COLOR_BASE_LIGHTNESS = 58;
export const COLOR_LIGHTNESS_PER_DEPTH = 4;
export const COLOR_MAX_LIGHTNESS = 76;

const TAU = 2 * Math.PI;

export interface Hsl {
  /** Degrees, [0, 360). */
  h: number;
  /** Percent. */
  s: number;
  /** Percent. */
  l: number;
}

/** hue = (150 + 300 * midAngle / 2pi) mod 360; s = 88%; l = 58% + 4% per depth, capped at 76%. */
export function arcHsl(midAngle: number, depth: number): Hsl {
  const raw = 150 + (300 * midAngle) / TAU;
  const h = ((raw % 360) + 360) % 360;
  const l = Math.min(COLOR_MAX_LIGHTNESS, COLOR_BASE_LIGHTNESS + COLOR_LIGHTNESS_PER_DEPTH * depth);
  return { h, s: COLOR_SATURATION, l };
}

export function arcColor(midAngle: number, depth: number): string {
  const { h, s, l } = arcHsl(midAngle, depth);
  return `hsl(${h.toFixed(1)}, ${s}%, ${l}%)`;
}
