import { useEffect, useId, useState, type FormEvent, type ReactNode } from 'react';
import type { AuthStatus, ToolsStatus } from '@shared/contracts';
import { RootsList } from '../../components/roots-list';
import { useClient } from '../../ipc/client';
import { updateSettings, useSettingsStore } from '../../state/settings-store';
import layout from '../../styles/layout.module.css';
import styles from './settings.module.css';
import { ToolsStatusList } from './tools-status';

const STALE_DAYS_MIN = 1;
const STALE_DAYS_MAX = 365;
const STALE_DAYS_ERROR = `Enter a whole number of days from ${STALE_DAYS_MIN} to ${STALE_DAYS_MAX}.`;
export const SIGNED_OUT_COPY = 'Sign in to see summaries: run `claude` in Terminal and log in';

function parseStaleDays(text: string): number | null {
  const trimmed = text.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return value >= STALE_DAYS_MIN && value <= STALE_DAYS_MAX ? value : null;
}

function authCopy(state: AuthStatus['state'] | null): string {
  switch (state) {
    case null:
      return 'Checking Claude sign-in...';
    case 'signed_in':
      return 'Signed in to Claude.';
    case 'signed_out':
      return SIGNED_OUT_COPY;
    case 'unavailable':
      return 'Claude status is unavailable. Check that the claude CLI is installed.';
  }
}

export function SettingsScreen(): ReactNode {
  const client = useClient();
  const devRoots = useSettingsStore((s) => s.devRoots);
  const addedPaths = useSettingsStore((s) => s.addedPaths);
  const staleDays = useSettingsStore((s) => s.staleDays);
  const summaryAutoGenerate = useSettingsStore((s) => s.summaryAutoGenerate);
  const saveError = useSettingsStore((s) => s.lastError);

  const [draft, setDraft] = useState(String(staleDays));
  const [staleError, setStaleError] = useState<string | null>(null);
  const [auth, setAuth] = useState<AuthStatus['state'] | null>(null);
  const [tools, setTools] = useState<ToolsStatus | null | 'failed'>(null);
  const staleId = useId();
  const staleErrorId = useId();

  useEffect(() => {
    setDraft(String(staleDays));
  }, [staleDays]);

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

  function saveStaleDays(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const parsed = parseStaleDays(draft);
    if (parsed === null) {
      setStaleError(STALE_DAYS_ERROR);
      return;
    }
    setStaleError(null);
    void updateSettings(client, { staleDays: parsed });
  }

  return (
    <section className={layout.screen} aria-labelledby="screen-title">
      <h1 id="screen-title" className={layout.screenTitle}>
        Settings
      </h1>
      <div className={styles.page}>
        {saveError ? (
          <p role="alert" className={styles.saveError}>
            {saveError.message}
          </p>
        ) : null}

        <div className={styles.group}>
          <RootsList
            title="Dev roots"
            description="Folders scanned for git repositories and their worktrees."
            emptyText="No dev roots yet. Add the folder where your repositories live."
            paths={devRoots}
            onChange={(paths) => updateSettings(client, { devRoots: paths }).then(() => undefined)}
          />
          <RootsList
            title="Added paths"
            description="Extra folders to include in the scan."
            emptyText="No extra paths added."
            paths={addedPaths}
            onChange={(paths) =>
              updateSettings(client, { addedPaths: paths }).then(() => undefined)
            }
          />
        </div>

        <form className={styles.group} onSubmit={saveStaleDays} noValidate>
          <h2 className={styles.heading}>
            <label htmlFor={staleId}>Stale threshold (days)</label>
          </h2>
          <p className={styles.note}>
            Worktrees untouched for this long are marked stale. Default 14.
          </p>
          <div className={styles.inline}>
            <input
              id={staleId}
              className={styles.input}
              type="text"
              inputMode="numeric"
              value={draft}
              aria-invalid={staleError !== null}
              aria-describedby={staleError ? staleErrorId : undefined}
              onChange={(event) => setDraft(event.target.value)}
            />
            <button type="submit" className={styles.button}>
              Save
            </button>
          </div>
          {staleError ? (
            <p id={staleErrorId} role="alert" className={styles.fieldError}>
              {staleError}
            </p>
          ) : null}
        </form>

        <div className={styles.group}>
          <h2 className={styles.heading}>Claude</h2>
          <p className={styles.note} data-testid="auth-status">
            {authCopy(auth)}
          </p>
          <label className={styles.toggle}>
            <input
              type="checkbox"
              checked={summaryAutoGenerate}
              onChange={(event) =>
                void updateSettings(client, { summaryAutoGenerate: event.target.checked })
              }
            />
            <span>Generate summaries automatically</span>
          </label>
          <p className={styles.note}>
            Summaries use your Claude subscription quota. Turn this off to generate them only when
            you ask.
          </p>
        </div>

        <div className={styles.group}>
          <h2 className={styles.heading}>Tools</h2>
          {tools === null ? <p className={styles.note}>Checking tools...</p> : null}
          {tools === 'failed' ? (
            <p className={styles.note}>The tool status could not be read.</p>
          ) : null}
          {tools !== null && tools !== 'failed' ? <ToolsStatusList status={tools} /> : null}
        </div>
      </div>
    </section>
  );
}
