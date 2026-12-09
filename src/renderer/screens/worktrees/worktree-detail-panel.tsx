import { useState, type ReactNode } from 'react';
import type { CleanupAction, ItemId, SummaryState, WorktreeItem } from '@shared/contracts';
import { formatBytes } from '@lib/format/format';
import { reasonCopy } from '@lib/safety/display';
import { cx } from '../../components/cx';
import { agentUnavailableCopy } from '../../components/agent-copy';
import { StatusMessage } from '../../components/status-message';
import { invalidateResource, useKeyedResource } from '../../hooks/use-keyed-resource';
import { useClaudeTool } from '../../hooks/use-claude-tool';
import { useClient } from '../../ipc/client';
import { useSettingsStore } from '../../state/settings-store';
import { useUiStore } from '../../state/ui-store';
import {
  badgeText,
  detachedLabel,
  gitFacts,
  shortDate,
  shortSha,
  summaryKey,
  upstreamLine,
} from './worktree-format';
import styles from './worktrees.module.css';

const TOP_FOLDERS = 5;

type UnavailableReason = Extract<SummaryState, { state: 'unavailable' }>['reason'];

const UNAVAILABLE_COPY: Record<UnavailableReason, string> = {
  auth_required: 'Sign in to see summaries: run `claude` in Terminal and log in.',
  disabled: 'Summaries are turned off.',
  agent_unavailable: "Claude isn't available right now.",
  failed: "The summary couldn't be generated.",
  not_summarizable: "No summary: this worktree's folder is missing or isn't a git checkout.",
};

const REGENERABLE: ReadonlySet<UnavailableReason> = new Set(['failed', 'agent_unavailable']);

function SummarySection({
  item,
  now,
  autoGenerate,
}: {
  item: WorktreeItem;
  now: number;
  autoGenerate: boolean;
}): ReactNode {
  const client = useClient();
  const [requested, setRequested] = useState(false);
  const [regenerating, setRegenerating] = useState(false);
  const [regenerated, setRegenerated] = useState<SummaryState | null>(null);
  const [regenError, setRegenError] = useState<string | null>(null);

  const key = summaryKey(item);
  const resource = useKeyedResource<SummaryState>(autoGenerate || requested ? key : null, () =>
    client.summaryGet(item.itemId),
  );
  const state: SummaryState | undefined = regenerated ?? resource.data;
  const claudeTool = useClaudeTool(
    state?.state === 'unavailable' && state.reason === 'agent_unavailable',
  );
  const facts = gitFacts(item, now);

  const regenerate = (): void => {
    setRegenerating(true);
    setRegenError(null);
    void client
      .summaryRegenerate(item.itemId)
      .then((result) => {
        if (result.ok) {
          setRegenerated(result.value);
          invalidateResource(key);
        } else {
          setRegenError(result.error.message);
        }
      })
      .finally(() => {
        setRegenerating(false);
      });
  };

  const canRegenerate =
    state?.state === 'ready' || (state?.state === 'unavailable' && REGENERABLE.has(state.reason));

  let body: ReactNode;
  if (!autoGenerate && !requested) {
    body = (
      <>
        <p className={styles.facts}>{facts}</p>
        <button
          type="button"
          className={styles.secondaryButton}
          onClick={() => {
            setRequested(true);
          }}
        >
          Generate summary
        </button>
      </>
    );
  } else if (!state && resource.status === 'error') {
    body = (
      <StatusMessage
        variant="error"
        title="Couldn't load the summary"
        description={resource.error?.message}
        action={{ label: 'Retry', onClick: resource.refetch }}
      />
    );
  } else if (!state) {
    body = (
      <p className={styles.muted} role="status">
        Loading summary…
      </p>
    );
  } else if (state.state === 'ready') {
    body = <p className={styles.summaryText}>{state.full}</p>;
  } else if (state.state === 'pending') {
    body = (
      <>
        <p className={styles.muted} role="status">
          Claude is still writing this summary.
        </p>
        <p className={styles.facts}>{facts}</p>
      </>
    );
  } else {
    body = (
      <>
        <p className={styles.muted}>
          {state.reason === 'agent_unavailable'
            ? agentUnavailableCopy(claudeTool, UNAVAILABLE_COPY.agent_unavailable)
            : UNAVAILABLE_COPY[state.reason]}
        </p>
        <p className={styles.facts}>{facts}</p>
      </>
    );
  }

  return (
    <section className={styles.section} aria-labelledby="wt-summary-title">
      <div className={styles.summaryHeader}>
        <h3 id="wt-summary-title" className={styles.sectionTitle}>
          Claude&apos;s summary
        </h3>
        {state?.state === 'ready' ? (
          <span className={styles.cachedLine}>
            {`cached · HEAD ${shortSha(state.headSha ?? item.headSha)}`}
          </span>
        ) : null}
      </div>
      {body}
      {regenError ? (
        <p role="alert" className={styles.inlineError}>
          {regenError}
        </p>
      ) : null}
      {canRegenerate ? (
        <button
          type="button"
          className={styles.secondaryButton}
          disabled={regenerating}
          onClick={regenerate}
        >
          {regenerating ? 'Regenerating…' : 'Regenerate'}
        </button>
      ) : null}
    </section>
  );
}

function Actions({ item }: { item: WorktreeItem }): ReactNode {
  const client = useClient();
  const openSheet = useUiStore((state) => state.openSheet);
  const [busy, setBusy] = useState<CleanupAction | null>(null);
  const [error, setError] = useState<string | null>(null);

  const buildBytes = item.buildDirs.reduce((sum, dir) => sum + dir.sizeBytes, 0);
  const removable = item.safety.removable;
  const canClear = !item.flags.primary && !item.flags.missing && item.buildDirs.length > 0;
  const canDeleteBranch = removable && item.branch !== null;

  const start = (action: CleanupAction): void => {
    setBusy(action);
    setError(null);
    void client
      .planCreate({ itemIds: [item.itemId], action })
      .then((result) => {
        if (result.ok) openSheet({ source: 'direct', planId: result.value.planId });
        else setError(result.error.message);
      })
      .finally(() => {
        setBusy(null);
      });
  };

  return (
    <section className={styles.actions} aria-label="Actions">
      {error ? (
        <p role="alert" className={styles.inlineError}>
          {error}
        </p>
      ) : null}
      <button
        type="button"
        className={styles.dangerButton}
        disabled={!removable || busy !== null}
        aria-describedby={removable ? undefined : 'wt-reasons'}
        onClick={() => {
          start('remove');
        }}
      >
        Remove worktree
      </button>
      <button
        type="button"
        className={styles.secondaryButton}
        disabled={!canDeleteBranch || busy !== null}
        aria-describedby={removable ? undefined : 'wt-reasons'}
        onClick={() => {
          start('remove_with_branch');
        }}
      >
        Remove worktree + delete branch
      </button>
      <button
        type="button"
        className={styles.secondaryButton}
        disabled={!canClear || busy !== null}
        aria-describedby="wt-clear-note"
        onClick={() => {
          start('clear_build_dirs');
        }}
      >
        {`Clear build dirs only (${formatBytes(buildBytes)})`}
      </button>
      <p id="wt-clear-note" className={styles.facts}>
        {canClear
          ? "Keeps the worktree. You'll need to reinstall dependencies or rebuild afterwards."
          : 'No build folders to clear here.'}
      </p>
    </section>
  );
}

function Details({ item, now }: { item: WorktreeItem; now: number }): ReactNode {
  const autoGenerate = useSettingsStore((state) => state.summaryAutoGenerate);
  const badge = badgeText(item);
  const buildBytes = item.buildDirs.reduce((sum, dir) => sum + dir.sizeBytes, 0);
  const folders = [...item.breakdown]
    .sort((a, b) => b.sizeBytes - a.sizeBytes)
    .slice(0, TOP_FOLDERS);
  return (
    <>
      <div className={styles.panelHead}>
        <div className={styles.eyebrow}>{item.repo}</div>
        <h2 className={styles.panelTitle}>{detachedLabel(item)}</h2>
        <div className={styles.panelPath} title={item.path}>
          {item.path}
        </div>
      </div>

      <dl className={styles.stats}>
        <div className={styles.stat}>
          <dt>Size</dt>
          <dd>{formatBytes(item.sizeBytes, { upTo: true })}</dd>
        </div>
        <div className={styles.stat}>
          <dt>Last touched</dt>
          <dd>{shortDate(item.lastTouched)}</dd>
        </div>
        <div className={styles.stat}>
          <dt>Git state</dt>
          <dd>
            <span className={cx(styles.badge, styles[`badge_${badge.key}`])}>{badge.label}</span>
            <span className={styles.factsLine}>{upstreamLine(item)}</span>
          </dd>
        </div>
        <div className={styles.stat}>
          <dt>Working tree</dt>
          <dd>
            {item.flags.dirty
              ? `${item.dirtyFileCount} ${item.dirtyFileCount === 1 ? 'file' : 'files'} uncommitted`
              : 'Clean'}
          </dd>
        </div>
      </dl>

      <section className={styles.section} aria-labelledby="wt-safety-title">
        <h3 id="wt-safety-title" className={styles.sectionTitle}>
          {`Safety: ${item.safety.verdict}`}
        </h3>
        <ul id="wt-reasons" className={styles.reasons}>
          {item.safety.reasons.map((reason) => (
            <li key={reason}>{reasonCopy(reason)}</li>
          ))}
        </ul>
      </section>

      <SummarySection item={item} now={now} autoGenerate={autoGenerate} />

      <section className={styles.section} aria-labelledby="wt-space-title">
        <h3 id="wt-space-title" className={styles.sectionTitle}>
          Where the space is
        </h3>
        {folders.length === 0 ? (
          <p className={styles.muted}>No size breakdown yet.</p>
        ) : (
          <ul className={styles.spaceList}>
            {folders.map((entry) => (
              <li key={entry.path} className={styles.spaceRow}>
                <span className={styles.mono}>{entry.path}</span>
                <span>{formatBytes(entry.sizeBytes)}</span>
              </li>
            ))}
          </ul>
        )}
        <p className={styles.facts}>{`Build folders you can clear: ${formatBytes(buildBytes)}`}</p>
      </section>

      <Actions item={item} />
    </>
  );
}

export interface WorktreeDetailPanelProps {
  itemId: ItemId | null;
  /** Identifies the scan the details belong to, so a rescan refetches them. */
  scannedAt: number | null;
  now: number;
}

function DetailBody({
  itemId,
  scannedAt,
  now,
}: {
  itemId: ItemId;
  scannedAt: number | null;
  now: number;
}): ReactNode {
  const client = useClient();
  const details = useKeyedResource(`worktree:details:${itemId}:${scannedAt ?? 0}`, () =>
    client.worktreeDetails(itemId),
  );
  if (details.status === 'error' && !details.data) {
    return (
      <StatusMessage
        variant="error"
        title="Couldn't load this worktree"
        description={details.error?.message}
        action={{ label: 'Retry', onClick: details.refetch, primary: true }}
      />
    );
  }
  if (!details.data) {
    return (
      <p className={styles.muted} role="status">
        Loading details…
      </p>
    );
  }
  return <Details item={details.data.item} now={now} />;
}

/** Right-hand panel for the selected worktree: facts, summary, space breakdown and actions. */
export function WorktreeDetailPanel({
  itemId,
  scannedAt,
  now,
}: WorktreeDetailPanelProps): ReactNode {
  return (
    <aside className={styles.panel} aria-label="Selected worktree">
      {itemId ? (
        <DetailBody key={itemId} itemId={itemId} scannedAt={scannedAt} now={now} />
      ) : (
        <p className={styles.muted}>Select a worktree to see its details and actions.</p>
      )}
    </aside>
  );
}
