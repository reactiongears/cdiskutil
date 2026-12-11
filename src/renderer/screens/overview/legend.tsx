import type { ReactNode } from 'react';
import type { ScanResult } from '@shared/contracts';
import { formatBytes } from '@lib/format/format';
import { tileBucket, type TileBucket } from '@lib/safety/display';
import {
  buildHierarchy,
  DOCKER_ID,
  ROOT_ID,
  WORKTREES_ID,
  type HierarchyNode,
} from '@lib/sunburst/build-hierarchy';
import { layoutSunburst, SMALL_NAME } from '@lib/sunburst/layout-sunburst';
import { cx } from '../../components/cx';
import styles from './overview.module.css';

/** Repos listed by name before the rest fold into "N other repos". */
export const LEGEND_TOP_REPOS = 3;

/** A row's verdict: the one tile bucket all its items share, or mixed. */
export type Verdict = TileBucket | 'mixed';

export interface LegendRow {
  key: string;
  label: string;
  /** Small muted text after the label, e.g. "4 worktrees". */
  detail: string | null;
  sizeBytes: number;
  /** Swatch colour from the sunburst, or null when the chart does not draw this row. */
  color: string | null;
  verdict: Verdict | null;
}

export interface LegendGroup {
  key: string;
  label: string;
  sizeBytes: number;
  color: string | null;
  rows: LegendRow[];
}

export interface LegendModel {
  groups: LegendGroup[];
  worktreeBytes: number;
  dockerBytes: number;
  totalBytes: number;
  /** Bytes in the chart's merged "smaller objects…" segments. */
  smallBytes: number;
}

export const VERDICT_LABEL: Record<Verdict, string> = {
  safe: 'Safe to remove',
  review: 'Worth a look',
  unsaved: 'Has unsaved work',
  keep: 'Keep',
  mixed: 'Mixed',
};

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** Items sharing one bucket give that verdict; a spread gives mixed; no known items give null. */
function verdictOf(
  nodes: readonly HierarchyNode[],
  buckets: ReadonlyMap<string, TileBucket>,
): Verdict | null {
  const seen = new Set<TileBucket>();
  const visit = (node: HierarchyNode): void => {
    const bucket = node.itemId === undefined ? undefined : buckets.get(node.itemId);
    if (bucket !== undefined) seen.add(bucket);
    for (const child of node.children ?? []) visit(child);
  };
  for (const node of nodes) visit(node);
  if (seen.size === 0) return null;
  const [only] = seen;
  return seen.size === 1 && only !== undefined ? only : 'mixed';
}

function sum(nodes: readonly HierarchyNode[]): number {
  return nodes.reduce((total, node) => total + node.sizeBytes, 0);
}

/** Legend rows for one scan: top repos, the remainder, Docker categories, merged remainder. */
export function buildLegend(result: ScanResult): LegendModel {
  const root = buildHierarchy(result);
  const arcs = root.sizeBytes > 0 ? layoutSunburst(root, ROOT_ID) : [];
  const fills = new Map(arcs.map((arc) => [arc.id, arc.fill] as const));
  const smallBytes = arcs.filter((arc) => arc.merged).reduce((t, arc) => t + arc.sizeBytes, 0);

  const buckets = new Map<string, TileBucket>();
  for (const item of [...result.worktrees, ...result.dockerItems]) {
    buckets.set(item.itemId, tileBucket(item.safety.tile));
  }

  const groups: LegendGroup[] = [];
  const worktrees = root.children?.find((node) => node.id === WORKTREES_ID);
  if (worktrees) {
    const repos = [...(worktrees.children ?? [])].sort((a, b) => b.sizeBytes - a.sizeBytes);
    const rows: LegendRow[] = repos.slice(0, LEGEND_TOP_REPOS).map((repo) => ({
      key: repo.id,
      label: repo.name,
      detail: plural(repo.children?.length ?? 0, 'worktree', 'worktrees'),
      sizeBytes: repo.sizeBytes,
      color: fills.get(repo.id) ?? null,
      verdict: verdictOf([repo], buckets),
    }));
    const rest = repos.slice(LEGEND_TOP_REPOS);
    const [firstRest] = rest;
    if (firstRest) {
      rows.push({
        key: 'other-repos',
        label: plural(rest.length, 'other repo', 'other repos'),
        detail: null,
        sizeBytes: sum(rest),
        color: fills.get(firstRest.id) ?? null,
        verdict: verdictOf(rest, buckets),
      });
    }
    groups.push({
      key: worktrees.id,
      label: 'Git worktrees',
      sizeBytes: worktrees.sizeBytes,
      color: fills.get(worktrees.id) ?? null,
      rows,
    });
  }

  const docker = root.children?.find((node) => node.id === DOCKER_ID);
  if (docker) {
    groups.push({
      key: docker.id,
      label: 'Docker',
      sizeBytes: docker.sizeBytes,
      color: fills.get(docker.id) ?? null,
      rows: (docker.children ?? []).map((category) => ({
        key: category.id,
        label: category.name,
        detail: null,
        sizeBytes: category.sizeBytes,
        color: fills.get(category.id) ?? null,
        verdict: verdictOf([category], buckets),
      })),
    });
  }

  return {
    groups,
    worktreeBytes: worktrees?.sizeBytes ?? 0,
    dockerBytes: docker?.sizeBytes ?? 0,
    totalBytes: root.sizeBytes,
    smallBytes,
  };
}

const VERDICT_CLASS: Record<Verdict, string | undefined> = {
  safe: styles.verdictSafe,
  review: styles.verdictReview,
  unsaved: styles.verdictUnsaved,
  keep: styles.verdictKeep,
  mixed: styles.verdictMixed,
};

const VERDICT_ICON: Record<Verdict, ReactNode> = {
  safe: <path d="M5 12.5l4.5 4.5L19 7.5" />,
  review: (
    <>
      <path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z" />
      <circle cx="12" cy="12" r="2.6" />
    </>
  ),
  unsaved: <path d="M12 4l9 16H3zM12 10v4.5M12 17.2v.3" />,
  keep: <path d="M12 3l8 3v6c0 4.8-3.4 7.9-8 9-4.6-1.1-8-4.2-8-9V6z" />,
  mixed: <path d="M6 12h.01M12 12h.01M18 12h.01" />,
};

/** Verdict as an icon plus its text label, so the meaning never rests on colour alone. */
export function VerdictBadge({ verdict }: { verdict: Verdict }): ReactNode {
  return (
    <span className={cx(styles.verdict, VERDICT_CLASS[verdict])}>
      <svg
        className={styles.verdictIcon}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        {VERDICT_ICON[verdict]}
      </svg>
      {VERDICT_LABEL[verdict]}
    </span>
  );
}

export function Swatch({ color, large }: { color: string | null; large?: boolean }): ReactNode {
  return (
    <svg
      className={cx(styles.swatch, large && styles.swatchLarge)}
      viewBox="0 0 10 10"
      aria-hidden="true"
    >
      <circle cx="5" cy="5" r="5" fill={color ?? 'currentColor'} />
    </svg>
  );
}

export function Legend({ model }: { model: LegendModel }): ReactNode {
  return (
    <section className={styles.legend} aria-label="Legend">
      {model.groups.map((group) => (
        <div key={group.key} className={styles.group}>
          <div className={styles.groupHead}>
            <Swatch color={group.color} large />
            <span>{group.label}</span>
            <span className={styles.size}>{formatBytes(group.sizeBytes)}</span>
          </div>
          <ul className={styles.rows}>
            {group.rows.map((row) => (
              <li key={row.key} className={styles.row}>
                <Swatch color={row.color} />
                <span className={styles.name}>{row.label}</span>
                {row.detail ? <span className={styles.detail}>{row.detail}</span> : null}
                {row.verdict ? <VerdictBadge verdict={row.verdict} /> : null}
                <span className={styles.size}>{formatBytes(row.sizeBytes)}</span>
              </li>
            ))}
          </ul>
        </div>
      ))}
      <div className={styles.legendFoot}>
        {model.smallBytes > 0 ? (
          <div className={styles.footRow}>
            <span>{SMALL_NAME}</span>
            <span>{formatBytes(model.smallBytes)}</span>
          </div>
        ) : null}
        <p className={styles.hint}>
          Each ring outward is one folder level deeper. Click a segment to zoom in; hover shows its
          path and git or Docker status.
        </p>
      </div>
    </section>
  );
}
