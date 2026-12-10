import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { AppError, AuthStatus, ToolsStatus } from '@shared/contracts';
import { RootsList } from '../../components/roots-list';
import { useClient } from '../../ipc/client';
import { useScanStore } from '../../state/scan-store';
import { updateSettings, useSettingsStore } from '../../state/settings-store';
import { ToolsStatusList } from '../settings/tools-status';
import styles from './first-run.module.css';

type StepId = 'welcome' | 'roots' | 'access' | 'tools' | 'scan';

const STEPS: readonly { id: StepId; title: string }[] = [
  { id: 'welcome', title: 'Welcome to cdiskutil' },
  { id: 'roots', title: 'Where do you keep your projects?' },
  { id: 'access', title: 'Full Disk Access' },
  { id: 'tools', title: 'Tools cdiskutil uses' },
  { id: 'scan', title: 'Ready to scan' },
];

function authCopy(state: AuthStatus['state'] | null): string {
  switch (state) {
    case null:
      return 'Checking Claude sign-in...';
    case 'signed_in':
      return 'Signed in to Claude. Summaries and chat are available.';
    case 'signed_out':
      return 'Not signed in to Claude. Run claude in Terminal and sign in to use summaries and chat. Everything else works without it.';
    case 'unavailable':
      return 'Claude status is unavailable. Check that the claude CLI is installed to use summaries and chat.';
  }
}

function ToolsStep({
  tools,
  auth,
}: {
  tools: ToolsStatus | null | 'failed';
  auth: AuthStatus['state'] | null;
}): ReactNode {
  return (
    <>
      <p className={styles.text}>
        cdiskutil reads git and Docker to find what is using your disk. Claude is optional.
      </p>
      {tools === null ? (
        <p className={styles.text} role="status">
          Checking tools...
        </p>
      ) : tools === 'failed' ? (
        <p className={styles.text}>Tool status is unavailable right now.</p>
      ) : (
        <ToolsStatusList status={tools} />
      )}
      <p className={styles.text} data-testid="auth-status">
        {authCopy(auth)}
      </p>
    </>
  );
}

/**
 * The first-run flow, shown instead of the app until settings.firstRunCompleted is true. It never
 * starts a scan on its own: only "Start scan" does, and that also marks the wizard as finished.
 */
export function FirstRunWizard(): ReactNode {
  const client = useClient();
  const [step, setStep] = useState<StepId>('welcome');
  // Seeded once: saved roots win, otherwise the suggestions found in settings:get.
  const [roots, setRoots] = useState<string[]>(() => {
    const { devRoots, suggestedRoots: suggested } = useSettingsStore.getState();
    return devRoots.length > 0 ? devRoots : suggested;
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [settingsOpened, setSettingsOpened] = useState(false);
  const [tools, setTools] = useState<ToolsStatus | null | 'failed'>(null);
  const [auth, setAuth] = useState<AuthStatus['state'] | null>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);

  const index = STEPS.findIndex((entry) => entry.id === step);
  const title = STEPS[index]?.title ?? '';

  useEffect(() => {
    headingRef.current?.focus();
  }, [step]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const [authResult, toolsResult] = await Promise.all([
        client.authStatus(),
        client.toolsStatus(),
      ]);
      if (cancelled) return;
      setAuth(authResult.ok ? authResult.value.state : 'unavailable');
      setTools(toolsResult.ok ? toolsResult.value : 'failed');
    })();
    return () => {
      cancelled = true;
    };
  }, [client]);

  function go(next: StepId): void {
    setError(null);
    setStep(next);
  }

  function showError(appError: AppError): void {
    setError(appError.message);
  }

  async function saveRoots(): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      const saved = await updateSettings(client, { devRoots: roots });
      if (saved) setStep('access');
      else {
        const failure = useSettingsStore.getState().lastError;
        setError(failure?.message ?? 'Your folders could not be saved. Try again.');
      }
    } finally {
      setBusy(false);
    }
  }

  async function openPrivacySettings(): Promise<void> {
    setError(null);
    const result = await client.systemOpenPrivacySettings();
    if (result.ok) setSettingsOpened(true);
    else showError(result.error);
  }

  async function startScan(): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      const started = await client.scanStart({ force: true });
      const scan = useScanStore.getState();
      if (!started.ok) scan.setError(started.error);
      else if (started.value.status !== 'cached') scan.setStarting();
      // Completing the wizard swaps in the app, which shows the scan (or its failure) itself.
      const saved = await updateSettings(client, { firstRunCompleted: true });
      if (!saved) {
        const failure = useSettingsStore.getState().lastError;
        setError(failure?.message ?? 'Setup could not be saved. Try again.');
      }
    } finally {
      setBusy(false);
    }
  }

  let body: ReactNode;
  let actions: ReactNode;
  switch (step) {
    case 'welcome':
      body = (
        <p className={styles.text}>
          cdiskutil shows where your git worktrees and Docker data are using disk space, and helps
          you clean up safely. A scan only reads; nothing is changed or removed until you confirm a
          cleanup. Setup takes a minute.
        </p>
      );
      actions = (
        <button
          type="button"
          className={styles.primary}
          onClick={() => {
            go('roots');
          }}
        >
          Get started
        </button>
      );
      break;
    case 'roots':
      body = (
        <RootsList
          title="Dev folders"
          description="cdiskutil looks for git worktrees inside these folders. We suggested folders from your Claude projects."
          emptyText="No folders yet. Add the folder where you keep your projects."
          paths={roots}
          onChange={(next) => {
            setRoots(next);
          }}
        />
      );
      actions = (
        <>
          <button
            type="button"
            className={styles.secondary}
            onClick={() => {
              go('welcome');
            }}
          >
            Back
          </button>
          <button
            type="button"
            className={styles.primary}
            disabled={busy}
            onClick={() => void saveRoots()}
          >
            Save and continue
          </button>
        </>
      );
      break;
    case 'access':
      body = (
        <>
          <p className={styles.text}>
            macOS keeps some folders private, such as Documents and Desktop. Without Full Disk
            Access, cdiskutil may be unable to read parts of your dev folders, and their sizes will
            be missing.
          </p>
          <ol className={styles.steps}>
            <li>Click Open System Settings.</li>
            <li>
              Click <strong>+</strong> under the list and choose <strong>cdiskutil</strong> from
              Applications. macOS only lists an app after you add it.
            </li>
            <li>Switch cdiskutil on, then quit and reopen it.</li>
          </ol>
          <p className={styles.text}>
            macOS only applies the change to apps that start afterwards. You can also do this later.
          </p>
          {settingsOpened ? (
            <p className={styles.text} role="status">
              System Settings is open. Add cdiskutil with +, switch it on, then continue.
            </p>
          ) : null}
        </>
      );
      actions = (
        <>
          <button
            type="button"
            className={styles.secondary}
            onClick={() => {
              go('roots');
            }}
          >
            Back
          </button>
          <button
            type="button"
            className={styles.secondary}
            onClick={() => void openPrivacySettings()}
          >
            Open System Settings
          </button>
          <button
            type="button"
            className={styles.primary}
            onClick={() => {
              go('tools');
            }}
          >
            {settingsOpened ? 'Continue' : 'Continue without'}
          </button>
        </>
      );
      break;
    case 'tools':
      body = <ToolsStep tools={tools} auth={auth} />;
      actions = (
        <>
          <button
            type="button"
            className={styles.secondary}
            onClick={() => {
              go('access');
            }}
          >
            Back
          </button>
          <button
            type="button"
            className={styles.primary}
            onClick={() => {
              go('scan');
            }}
          >
            Continue
          </button>
        </>
      );
      break;
    case 'scan':
      body = (
        <p className={styles.text}>
          {roots.length === 0
            ? 'You have not picked a dev folder, so the scan will only look at Docker. You can add folders in Settings at any time.'
            : `cdiskutil will scan ${roots.length === 1 ? '1 dev folder' : `${roots.length} dev folders`} and Docker. This can take a little while the first time.`}
        </p>
      );
      actions = (
        <>
          <button
            type="button"
            className={styles.secondary}
            onClick={() => {
              go('tools');
            }}
          >
            Back
          </button>
          <button
            type="button"
            className={styles.primary}
            disabled={busy}
            onClick={() => void startScan()}
          >
            Start scan
          </button>
        </>
      );
      break;
  }

  return (
    <main className={styles.page} aria-label="First-run setup">
      <div className={styles.card}>
        <p className={styles.progress}>
          Step {index + 1} of {STEPS.length}
        </p>
        <h1 ref={headingRef} tabIndex={-1} className={styles.heading}>
          {title}
        </h1>
        <div className={styles.body}>{body}</div>
        {error ? (
          <p role="alert" className={styles.error}>
            {error}
          </p>
        ) : null}
        <div className={styles.actions}>{actions}</div>
      </div>
    </main>
  );
}
