import { useState, type ReactNode } from 'react';
import type { DockerItem, ItemId, SummaryState } from '@shared/contracts';
import { formatBytes } from '@lib/format/format';
import { reasonCopy } from '@lib/safety/display';
import { agentUnavailableCopy } from '../../components/agent-copy';
import { StatusMessage } from '../../components/status-message';
import { invalidateResource, useKeyedResource } from '../../hooks/use-keyed-resource';
import { useClaudeTool } from '../../hooks/use-claude-tool';
import { useClient } from '../../ipc/client';
import { useSettingsStore } from '../../state/settings-store';
import { useUiStore } from '../../state/ui-store';
import {
  activity,
  queueLabel,
  shortId,
  stateLabel,
  summaryKey,
  usedBy,
  verdictLabel,
} from './docker-format';
import styles from './docker.module.css';

type UnavailableReason = Extract<SummaryState, { state: 'unavailable' }>['reason'];

const UNAVAILABLE_COPY: Record<UnavailableReason, string> = {
  auth_required: 'Sign in to see summaries: run `claude` in Terminal and log in.',
  disabled: 'Summaries are turned off.',
  agent_unavailable: "Claude isn't available right now.",
  failed: "The summary couldn't be generated.",
  not_summarizable: "The summary couldn't be generated.",
};

const REGENERABLE: ReadonlySet<UnavailableReason> = new Set(['failed', 'agent_unavailable']);

const KIND_LABEL: Record<DockerItem['dockerKind'], string> = {
  volume: 'Volume',
  image: 'Image',
  container: 'Container',
  action: 'Prune action',
};

function eyebrow(item: DockerItem): string {
  const kind = KIND_LABEL[item.dockerKind];
  return item.safety.tile === 'database' ? `${kind} · local database` : kind;
}

function sizeText(item: DockerItem): string {
  if (item.dockerKind !== 'action') return formatBytes(item.sizeBytes);
  return formatBytes(item.sizeBytes, { upTo: item.dockerId === 'image-prune' });
}

function ClaudesRead({ item }: { item: DockerItem }): ReactNode {
  const client = useClient();
  const autoGenerate = useSettingsStore((state) => state.summaryAutoGenerate);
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
      <button
        type="button"
        className={styles.secondaryButton}
        onClick={() => {
          setRequested(true);
        }}
      >
        Generate summary
      </button>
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
      <p className={styles.muted} role="status">
        Claude is still writing this summary.
      </p>
    );
  } else {
    body = (
      <p className={styles.muted}>
        {state.reason === 'agent_unavailable'
          ? agentUnavailableCopy(claudeTool, UNAVAILABLE_COPY.agent_unavailable)
          : UNAVAILABLE_COPY[state.reason]}
      </p>
    );
  }

  return (
    <section className={styles.section} aria-labelledby="dk-read-title">
      <h3 id="dk-read-title" className={styles.sectionTitle}>
        Claude&apos;s read
      </h3>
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

function QueueButton({ item }: { item: DockerItem }): ReactNode {
  const addToQueue = useUiStore((state) => state.addToQueue);
  const queued = useUiStore((state) => state.cleanupQueue.has(item.itemId));
  const removable = item.safety.removable;
  return (
    <section className={styles.actions} aria-label="Actions">
      <button
        type="button"
        className={styles.primaryButton}
        disabled={!removable || queued}
        aria-describedby={removable ? undefined : 'dk-panel-reasons'}
        onClick={() => {
          addToQueue([
            {
              itemId: item.itemId,
              label: queueLabel(item),
              sizeBytes: item.sizeBytes,
              override: false,
            },
          ]);
        }}
      >
        {queued ? 'In the cleanup queue' : 'Add to cleanup queue'}
      </button>
      {item.safety.needsTypedConfirm ? (
        <p className={styles.note}>Removing it needs you to type its name in the confirmation.</p>
      ) : null}
    </section>
  );
}

function Details({
  item,
  usedByNames,
  now,
}: {
  item: DockerItem;
  usedByNames: readonly string[];
  now: number;
}): ReactNode {
  const when = activity(item, now);
  const isAction = item.dockerKind === 'action';
  const usedByText = usedByNames.length > 0 ? usedByNames.join(', ') : usedBy(item);
  return (
    <>
      <div className={styles.panelHead}>
        <div className={styles.eyebrow}>{eyebrow(item)}</div>
        <h2 className={styles.panelTitle}>{item.name}</h2>
        {item.dockerKind === 'image' || item.dockerKind === 'container' ? (
          <div className={styles.panelId}>{shortId(item.dockerId)}</div>
        ) : null}
      </div>

      <dl className={styles.stats}>
        <div className={styles.stat}>
          <dt>{isAction ? 'Reclaimable now' : 'Size'}</dt>
          <dd>{sizeText(item)}</dd>
        </div>
        {item.dockerKind === 'container' ? (
          <div className={styles.stat}>
            <dt>State</dt>
            <dd>{stateLabel(item)}</dd>
          </div>
        ) : null}
        {isAction ? null : (
          <>
            <div className={styles.stat}>
              <dt>{item.dockerKind === 'container' ? 'Image' : 'Used by'}</dt>
              <dd>{item.dockerKind === 'container' ? (item.meta.imageName ?? '—') : usedByText}</dd>
            </div>
            <div className={styles.stat}>
              <dt>Date</dt>
              <dd>
                {when.age}
                <span className={styles.factsLine}>{when.source}</span>
              </dd>
            </div>
          </>
        )}
      </dl>

      <section className={styles.section} aria-labelledby="dk-safety-title">
        <h3 id="dk-safety-title" className={styles.sectionTitle}>
          {`Safety: ${verdictLabel(item)}`}
        </h3>
        {item.safety.reasons.length > 0 ? (
          <ul id="dk-panel-reasons" className={styles.reasons}>
            {item.safety.reasons.map((reason) => (
              <li key={reason}>{reasonCopy(reason)}</li>
            ))}
          </ul>
        ) : (
          <p id="dk-panel-reasons" className={styles.muted}>
            {item.safety.removable ? 'Nothing is using it.' : 'It cannot be removed right now.'}
          </p>
        )}
      </section>

      <ClaudesRead item={item} />
      <QueueButton item={item} />
    </>
  );
}

export interface DockerDetailPanelProps {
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
  const details = useKeyedResource(`docker:details:${itemId}:${scannedAt ?? 0}`, () =>
    client.dockerDetails(itemId),
  );
  if (details.status === 'error' && !details.data) {
    return (
      <StatusMessage
        variant="error"
        title="Couldn't load this item"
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
  return <Details item={details.data.item} usedByNames={details.data.usedBy} now={now} />;
}

/** Right-hand panel for the selected Docker item: facts, safety reasons and Claude's read. */
export function DockerDetailPanel({ itemId, scannedAt, now }: DockerDetailPanelProps): ReactNode {
  return (
    <aside className={styles.panel} aria-label="Selected Docker item">
      {itemId ? (
        <DetailBody key={itemId} itemId={itemId} scannedAt={scannedAt} now={now} />
      ) : (
        <p className={styles.muted}>Select a volume, image or container to see its details.</p>
      )}
    </aside>
  );
}
