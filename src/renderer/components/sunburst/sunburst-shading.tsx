import { Fragment, useId, type ReactNode } from 'react';
import { GRADIENT_RADIUS, RING_GRADIENT_STOPS } from '@lib/sunburst/color';
import styles from './sunburst.module.css';

/** Shade per ring, darkest at the centre (as in docs/mockups/Main.dc.html). */
const RING_SHADE: readonly string[] = [
  '#8E90A0',
  '#8E90A0',
  '#8E90A0',
  '#9A9CAA',
  '#A6A8B4',
  '#B2B4BE',
];
const FALLBACK_SHADE = '#B2B4BE';

function shadeFor(ring: number): string {
  return RING_SHADE[ring] ?? FALLBACK_SHADE;
}

/**
 * Shading defs and the two overlays for one SVG layer. Defs appear once per call; each layer
 * gets its own gradient ids (useId), so two layers mounted during a crossfade never collide.
 * Coordinates are relative to the origin, which is the centre of the SVG's viewBox (the same
 * system the arc paths are drawn in). The overlays are pointer-events:none, so they never intercept segment hover or clicks.
 */
export function SunburstShading(): ReactNode {
  const base = useId().replace(/[^A-Za-z0-9_-]/g, '');
  const ringId = `${base}-ring`;
  const sheenId = `${base}-sheen`;

  return (
    <>
      <defs>
        <radialGradient
          id={ringId}
          gradientUnits="userSpaceOnUse"
          cx={0}
          cy={0}
          r={GRADIENT_RADIUS}
        >
          {RING_GRADIENT_STOPS.map((stop) => (
            <Fragment key={stop.ring}>
              <stop offset={stop.innerOffset} stopColor={shadeFor(stop.ring)} />
              <stop offset={stop.outerOffset} stopColor="#FFFFFF" />
            </Fragment>
          ))}
        </radialGradient>
        <linearGradient id={sheenId} x1={0} y1={0} x2={1} y2={1}>
          <stop offset={0} stopColor="#FFFFFF" stopOpacity={0.35} />
          <stop offset={0.55} stopColor="#FFFFFF" stopOpacity={0} />
        </linearGradient>
      </defs>
      <circle
        cx={0}
        cy={0}
        r={GRADIENT_RADIUS}
        fill={`url(#${ringId})`}
        className={styles.ringShade}
        pointerEvents="none"
      />
      <circle
        cx={0}
        cy={0}
        r={GRADIENT_RADIUS}
        fill={`url(#${sheenId})`}
        className={styles.sheen}
        pointerEvents="none"
      />
    </>
  );
}
