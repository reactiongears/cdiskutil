import { Fragment, useId, type ReactNode } from 'react';
import { GRADIENT_RADIUS, RING_GRADIENT_STOPS, VIEWBOX_RADIUS } from '@lib/sunburst/color';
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
 * The overlays are pointer-events:none, so they never intercept segment hover or clicks.
 */
export function SunburstShading(): ReactNode {
  const base = useId().replace(/[^A-Za-z0-9_-]/g, '');
  const ringId = `${base}-ring`;
  const sheenId = `${base}-sheen`;
  const centre = VIEWBOX_RADIUS;

  return (
    <>
      <defs>
        <radialGradient
          id={ringId}
          gradientUnits="userSpaceOnUse"
          cx={centre}
          cy={centre}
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
        cx={centre}
        cy={centre}
        r={GRADIENT_RADIUS}
        fill={`url(#${ringId})`}
        className={styles.ringShade}
        pointerEvents="none"
      />
      <circle
        cx={centre}
        cy={centre}
        r={GRADIENT_RADIUS}
        fill={`url(#${sheenId})`}
        className={styles.sheen}
        pointerEvents="none"
      />
    </>
  );
}
