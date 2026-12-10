import type { ReactNode } from 'react';
import type { AppError, ErrorCode, ScanProgress } from '@shared/contracts';
import { formatBytes } from '@lib/format/format';
import { scanPercent, scanPhaseLabel } from '@lib/format/scan-progress';
import { StatusMessage } from '../../components/status-message';
import { useClient, type CduClient } from '../../ipc/client';
import { useScanStore } from '../../state/scan-store';
import { useSettingsStore } from '../../state/settings-store';
import { useUiStore } from '../../state/ui-store';
import { ScanRing } from './scan-ring';
import styles from './overview.module.css';

/** Starts a scan and mirrors the outcome into the scan store, like the header's Rescan. */
function startScan(client: CduClient, force: boolean): void {
  void client.scanStart({ force }).then((outcome) => {
    const scan = useScanStore.getState();
    if (!outcome.ok) scan.setError(outcome.error);
    else if (outcome.value.status !== 'cached') scan.setStarting();
  });
}

/**
 * Picks a folder and adds it to the dev roots. A cancelled picker is a no-op: nothing is sent to
 * settings:set. Failures surface as a notice, never as the app-level settings error.
 */
async function addDevFolder(client: CduClient): Promise<void> {
  const { pushNotice } = useUiStore.getState();
  const picked = await client.dialogPickDirectory();
  if (!picked.ok) {
    pushNotice(picked.error.message);
    return;
  }
  const path = picked.value.path;
  if (path === null) return;

  let known = useSettingsStore.getState();
  if (!known.loaded) {
    const current = await client.settingsGet();
    if (!current.ok) {
      pushNotice(current.error.message);
      return;
    }
    known.apply(current.value);
    known = useSettingsStore.getState();
  }
  if (known.devRoots.includes(path)) return;

  const saved = await client.settingsSet({ devRoots: [...known.devRoots, path] });
  if (saved.ok) known.apply(saved.value);
  else pushNotice(saved.error.message);
}

/** No scan has run and none is running. */
export function NeverScannedState(): ReactNode {
  const client = useClient();
  return (
    <StatusMessage
      variant="empty"
      title="No scan yet"
      description="Scan your dev folders to see where worktrees and Docker data are using your disk. Nothing is changed or removed by a scan."
      action={{
        label: 'Start scan',
        primary: true,
        onClick: () => {
          startScan(client, false);
        },
      }}
      secondaryAction={{
        label: 'Add a dev folder',
        onClick: () => {
          void addDevFolder(client);
        },
      }}
    />
  );
}

/** A finished scan found no worktrees and no Docker items. */
export function NoReposState({ hasRoots }: { hasRoots: boolean }): ReactNode {
  const client = useClient();
  const addFolder = {
    label: 'Add a dev folder',
    onClick: () => {
      void addDevFolder(client);
    },
  };
  if (!hasRoots) {
    return (
      <StatusMessage
        variant="empty"
        title="No dev folders to scan"
        description="Add the folder where you keep your projects and cdiskutil will look for git worktrees inside it."
        action={{ ...addFolder, primary: true }}
      />
    );
  }
  return (
    <StatusMessage
      variant="empty"
      title="No git repos found"
      description="The scan didn't find any git repos in your dev folders. Add another folder, or scan again if you just created one."
      action={{ ...addFolder, primary: true }}
      secondaryAction={{
        label: 'Rescan',
        onClick: () => {
          startScan(client, true);
        },
      }}
    />
  );
}

interface FailureCopy {
  title: string;
  description: (error: AppError) => string;
}

const FAILURE_COPY: Partial<Record<ErrorCode, FailureCopy>> = {
  TOOL_MISSING: {
    title: 'A required tool is missing',
    description: () =>
      'cdiskutil needs git to find worktrees and could not run it. Install git (for example with xcode-select --install in Terminal), then scan again.',
  },
  BUSY: {
    title: 'Another scan is already running',
    description: () =>
      'Only one scan can run at a time. Wait for the current one to finish, then scan again.',
  },
  TIMEOUT: {
    title: 'The scan took too long',
    description: () =>
      'The scan timed out before it finished, often because a disk or folder is slow to respond. Try again, or remove very large folders from your dev folders.',
  },
  CANCELLED: {
    title: 'The scan was cancelled',
    description: () => 'You stopped the scan before it finished, so there is nothing to show yet.',
  },
};

const FALLBACK_FAILURE: FailureCopy = {
  title: "The scan didn't finish",
  description: (error) => error.message,
};

/** The scan failed and there is no earlier result to show. Copy depends on the error code. */
export function ScanFailedState({ error }: { error: AppError }): ReactNode {
  const client = useClient();
  const copy = FAILURE_COPY[error.code] ?? FALLBACK_FAILURE;
  return (
    <StatusMessage
      variant="error"
      title={copy.title}
      description={copy.description(error)}
      action={{
        label: 'Scan again',
        primary: true,
        onClick: () => {
          startScan(client, true);
        },
      }}
    />
  );
}

/** Folders the scan could not read: the Full Disk Access prompt with the paths and a restart hint. */
export function PermissionDeniedBanner({ paths }: { paths: readonly string[] }): ReactNode {
  const client = useClient();
  if (paths.length === 0) return null;
  const count = paths.length === 1 ? '1 folder' : `${paths.length} folders`;
  return (
    <StatusMessage
      variant="banner"
      tone="warn"
      title={`${count} couldn't be read — grant Full Disk Access`}
      description="In System Settings, click + under the Full Disk Access list, choose cdiskutil from Applications and switch it on. Then quit and reopen cdiskutil: macOS only applies the change to apps that start afterwards."
      details={{ summary: 'Folders that could not be read', items: paths }}
      action={{
        label: 'Open System Settings',
        onClick: () => {
          void client.systemOpenPrivacySettings();
        },
      }}
    />
  );
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

/** What the scan has found so far, e.g. "12 repos · 38 worktrees · 3.2 GB". */
function foundSoFar(progress: ScanProgress): string {
  return [
    plural(progress.repos, 'repo'),
    plural(progress.worktrees, 'worktree'),
    formatBytes(progress.bytes),
  ].join(' · ');
}

/**
 * Shown while the first scan has no result yet: a ring that fills with the scan's progress, the
 * phase, what has been found so far and the folder being read. With no progress event yet the
 * ring just turns.
 */
export function ScanningState(): ReactNode {
  const progress = useScanStore((state) => state.progress);
  const path = progress?.currentPath ?? null;

  return (
    <div className={styles.scanStage}>
      <div className={styles.scanCard}>
        <ScanRing percent={progress === null ? null : scanPercent(progress)} />
        {/* Only the phase is announced: the counts and the path change up to ten times a second. */}
        <div role="status" aria-live="polite" className={styles.scanPhase}>
          {progress === null ? 'Starting scan…' : scanPhaseLabel(progress.phase)}
        </div>
        <p className={styles.scanCounts}>{progress === null ? null : foundSoFar(progress)}</p>
        <p className={styles.scanPath} title={path ?? undefined}>
          <span className={styles.scanPathText}>{path}</span>
        </p>
      </div>
    </div>
  );
}
