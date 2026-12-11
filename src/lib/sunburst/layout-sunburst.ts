/**
 * Sunburst layout: d3-hierarchy partition (sorted by size) + d3-shape arc.
 * Pure functions. Re-roots at focusId (the focus is ring 0 and spans the full circle),
 * draws at most MAX_RINGS rings, and merges slivers into one "smaller objects…" node per parent.
 */
import { hierarchy, partition } from 'd3-hierarchy';
import { arc as d3Arc } from 'd3-shape';
import type { SunburstNode } from './build-hierarchy';
import { arcColor, MAX_RINGS, RING_RADII } from './color';

export const SMALL_SUFFIX = '/~small';
export const SMALL_NAME = 'smaller objects…';
export const DEFAULT_MIN_ANGLE_DEG = 0.5;
/** Fraction of the parent's size below which a child merges (0.5%). */
export const DEFAULT_MIN_FRACTION = 0.005;

const TAU = 2 * Math.PI;
const ANGLE_EPS = 1e-9;

export interface LayoutOptions {
  /** Rings to draw, 1..MAX_RINGS (default MAX_RINGS). */
  maxRings?: number;
  /** Arcs narrower than this many degrees merge (default 0.5). 0 disables. */
  minAngleDeg?: number;
  /** Arcs smaller than this fraction of their parent merge (default 0.005). 0 disables. */
  minFraction?: number;
  /**
   * Only for a `<parentId>/~small` focus: the focus id of the layout in which that merged arc
   * was displayed. The merged set depends on the scale it was merged at. Defaults to the root.
   */
  contextId?: string;
}

export interface Arc {
  id: string;
  /** null for the focus arc (depth 0). */
  parentId: string | null;
  name: string;
  /** Ring index, 0 = focus. */
  depth: number;
  startAngle: number;
  endAngle: number;
  midAngle: number;
  innerRadius: number;
  outerRadius: number;
  /** SVG path data from d3-shape arc. */
  d: string;
  sizeBytes: number;
  /** hsl() fill from the colour formula. */
  fill: string;
  /** True for a "smaller objects…" node. */
  merged: boolean;
  /** True when the node has children (including ones not drawn: merged or beyond the ring cap). */
  hasChildren: boolean;
  itemId?: string;
}

interface Norm {
  id: string;
  name: string;
  value: number;
  itemId?: string;
  children: Norm[];
  merged: boolean;
}

interface Pruned {
  id: string;
  parentId: string | null;
  name: string;
  value: number;
  itemId?: string;
  merged: boolean;
  hasChildren: boolean;
  children?: Pruned[];
}

interface ResolvedOptions {
  maxRings: number;
  minAngleDeg: number;
  minFraction: number;
}

function resolveOptions(opts: LayoutOptions | undefined): ResolvedOptions {
  const rings = Math.floor(opts?.maxRings ?? MAX_RINGS);
  return {
    maxRings: Math.min(MAX_RINGS, Math.max(1, Number.isFinite(rings) ? rings : MAX_RINGS)),
    minAngleDeg: opts?.minAngleDeg ?? DEFAULT_MIN_ANGLE_DEG,
    minFraction: opts?.minFraction ?? DEFAULT_MIN_FRACTION,
  };
}

/** Assigns ids, drops empty nodes, and derives each node's value from its leaves. */
function normalize(root: SunburstNode, index: Map<string, Norm>): Norm {
  const visit = (node: SunburstNode, parentId: string | null): Norm => {
    let id = node.id ?? (parentId === null ? 'root' : `${parentId}/${node.name}`);
    if (index.has(id)) {
      let n = 2;
      while (index.has(`${id}#${n}`)) n += 1;
      id = `${id}#${n}`;
    }
    const out: Norm = { id, name: node.name, value: 0, children: [], merged: false };
    if (node.itemId !== undefined) out.itemId = node.itemId;
    index.set(id, out);
    if (node.children !== undefined && node.children.length > 0) {
      let total = 0;
      for (const c of node.children) {
        const child = visit(c, id);
        if (child.value > 0) {
          out.children.push(child);
          total += child.value;
        } else {
          index.delete(child.id);
        }
      }
      out.value = total;
    } else {
      out.value = node.sizeBytes;
    }
    return out;
  };
  return visit(root, null);
}

/** Splits a parent's children into kept and small ones, at the angular scale `scale` = full circle. */
function splitSmall(
  parent: Norm,
  scale: number,
  o: ResolvedOptions,
): { keep: Norm[]; small: Norm[] } {
  const keep: Norm[] = [];
  const small: Norm[] = [];
  for (const c of parent.children) {
    const angleDeg = (c.value / scale) * 360;
    const isSmall =
      angleDeg < o.minAngleDeg - ANGLE_EPS || c.value < parent.value * o.minFraction - 1e-12;
    (isSmall ? small : keep).push(c);
  }
  // Merging every child would leave an arc that zooms into an identical copy of itself.
  if (keep.length === 0) return { keep: parent.children, small: [] };
  return { keep, small };
}

function makeMerged(parent: Norm, small: Norm[]): Norm {
  let value = 0;
  for (const c of small) value += c.value;
  return {
    id: `${parent.id}${SMALL_SUFFIX}`,
    name: SMALL_NAME,
    value,
    children: small,
    merged: true,
  };
}

/** Finds the node to lay out. `<parentId>/~small` resolves to the merged node for that parent. */
function resolveFocus(
  focusId: string,
  contextId: string | undefined,
  root: Norm,
  index: ReadonlyMap<string, Norm>,
  o: ResolvedOptions,
): Norm | null {
  const real = index.get(focusId);
  if (real !== undefined) return real;
  if (!focusId.endsWith(SMALL_SUFFIX)) return null;
  const parent = resolveFocus(focusId.slice(0, -SMALL_SUFFIX.length), contextId, root, index, o);
  if (parent === null) return null;
  // A nested merged node was displayed in the layout focused on its (merged) parent;
  // a first-level one in the layout focused on the context (default: root).
  const base = parent.merged ? parent : (contextId && index.get(contextId)) || root;
  const { small } = splitSmall(parent, base.value, o);
  return small.length === 0 ? null : makeMerged(parent, small);
}

function prune(
  n: Norm,
  parentId: string | null,
  depth: number,
  scale: number,
  o: ResolvedOptions,
): Pruned {
  const out: Pruned = {
    id: n.id,
    parentId,
    name: n.name,
    value: n.value,
    merged: n.merged,
    hasChildren: n.children.length > 0,
  };
  if (n.itemId !== undefined) out.itemId = n.itemId;
  if (!out.hasChildren || depth + 1 >= o.maxRings) return out;
  const { keep, small } = splitSmall(n, scale, o);
  const kids = keep.map((k) => prune(k, n.id, depth + 1, scale, o));
  if (small.length > 0) {
    const m = makeMerged(n, small);
    kids.push({
      id: m.id,
      parentId: n.id,
      name: m.name,
      value: m.value,
      merged: true,
      hasChildren: true,
    });
  }
  out.children = kids;
  return out;
}

function compareNodes(
  a: { data: Pruned; value?: number },
  b: { data: Pruned; value?: number },
): number {
  const am = a.data.merged ? 1 : 0;
  const bm = b.data.merged ? 1 : 0;
  if (am !== bm) return am - bm; // merged node always last
  const dv = (b.value ?? 0) - (a.value ?? 0);
  if (dv !== 0) return dv;
  return a.data.id < b.data.id ? -1 : a.data.id > b.data.id ? 1 : 0;
}

/** The four numbers that place one arc. */
export interface ArcGeometry {
  startAngle: number;
  endAngle: number;
  innerRadius: number;
  outerRadius: number;
}
type ArcDatum = ArcGeometry;

const arcPath = d3Arc<ArcDatum>()
  .startAngle((d) => d.startAngle)
  .endAngle((d) => d.endAngle)
  .innerRadius((d) => d.innerRadius)
  .outerRadius((d) => d.outerRadius)
  .digits(2);

/** SVG path data for an arc placed by `geometry` (used per frame by the zoom animation). */
export function arcPathData(geometry: ArcGeometry): string {
  return arcPath(geometry) ?? '';
}

/**
 * Lays out the sunburst for `focusId` (the root's id, any node id, or `<parentId>/~small`).
 * An unknown focus falls back to the root. Returns [] when there is nothing to draw.
 * Ids are derived from the input only, so identical input yields identical ids.
 */
export function layoutSunburst(root: SunburstNode, focusId: string, opts?: LayoutOptions): Arc[] {
  const o = resolveOptions(opts);
  const index = new Map<string, Norm>();
  const rootNorm = normalize(root, index);
  if (rootNorm.value <= 0) return [];
  const focus = resolveFocus(focusId, opts?.contextId, rootNorm, index, o) ?? rootNorm;

  const pruned = prune(focus, null, 0, focus.value, o);
  const tree = hierarchy(pruned, (d) => d.children)
    .sum((d) => (d.children === undefined ? d.value : 0))
    .sort(compareNodes);
  const laid = partition<Pruned>().size([TAU, 1])(tree);

  const arcs: Arc[] = [];
  for (const node of laid.descendants()) {
    const radii = RING_RADII[node.depth];
    if (radii === undefined) continue;
    const startAngle = node.x0;
    const endAngle = node.x1;
    const midAngle = (startAngle + endAngle) / 2;
    const data = node.data;
    const a: Arc = {
      id: data.id,
      parentId: data.parentId,
      name: data.name,
      depth: node.depth,
      startAngle,
      endAngle,
      midAngle,
      innerRadius: radii.inner,
      outerRadius: radii.outer,
      d:
        arcPath({
          startAngle,
          endAngle,
          innerRadius: radii.inner,
          outerRadius: radii.outer,
        }) ?? '',
      sizeBytes: data.value,
      fill: arcColor(midAngle, node.depth),
      merged: data.merged,
      hasChildren: data.hasChildren,
    };
    if (data.itemId !== undefined) a.itemId = data.itemId;
    arcs.push(a);
  }
  return arcs;
}

export interface ChildSummary {
  id: string;
  name: string;
  sizeBytes: number;
  itemId?: string;
  /** True when zooming into the node would show something (it has children). */
  hasChildren: boolean;
  merged: boolean;
}

export interface NodeSummary extends ChildSummary {
  /** Children the chart draws as their own segments at this scale, biggest first. */
  children: ChildSummary[];
  /** The children the chart folds into a "smaller objects…" sliver, or null when none merge. */
  smaller: { id: string; count: number; sizeBytes: number } | null;
}

function summaryOf(n: Norm): ChildSummary {
  const out: ChildSummary = {
    id: n.id,
    name: n.name,
    sizeBytes: n.value,
    hasChildren: n.children.length > 0,
    merged: n.merged,
  };
  if (n.itemId !== undefined) out.itemId = n.itemId;
  return out;
}

/**
 * What is inside `nodeId`, as the chart sees it when zoomed to `focusId`: its children biggest
 * first, with the slivers folded into one "smaller objects…" entry by the same rule the layout
 * uses (so its id zooms to the same merged node). Independent of the ring cap, so a node whose
 * children are not drawn yet still lists them. `focusContextId` is the focus a merged `focusId`
 * was displayed in. Null for an unknown node.
 */
export function summarizeNode(
  root: SunburstNode,
  nodeId: string,
  focusId: string,
  focusContextId?: string,
): NodeSummary | null {
  const o = resolveOptions(undefined);
  const index = new Map<string, Norm>();
  const rootNorm = normalize(root, index);
  if (rootNorm.value <= 0) return null;
  const focus = resolveFocus(focusId, focusContextId, rootNorm, index, o) ?? rootNorm;
  const node = resolveFocus(nodeId, focusId, rootNorm, index, o);
  if (node === null) return null;
  const { keep, small } =
    node.children.length > 0 ? splitSmall(node, focus.value, o) : { keep: [], small: [] };
  const sorted = [...keep].sort((a, b) => b.value - a.value || (a.id < b.id ? -1 : 1));
  return {
    ...summaryOf(node),
    children: sorted.map(summaryOf),
    smaller:
      small.length === 0
        ? null
        : {
            id: `${node.id}${SMALL_SUFFIX}`,
            count: small.length,
            sizeBytes: small.reduce((total, c) => total + c.value, 0),
          },
  };
}
