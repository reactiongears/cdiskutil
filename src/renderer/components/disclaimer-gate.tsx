import { useId, useRef, useState, type ReactNode } from 'react';
import { DELETE_DISCLAIMER } from '@shared/contracts';
import logoMark from '../assets/logo-mark.svg';
import { useClient } from '../ipc/client';
import { updateSettings, useSettingsStore } from '../state/settings-store';
import { useDialogFocus } from './confirm-sheet/use-dialog-focus';
import { cx } from './cx';
import styles from './disclaimer-gate.module.css';

export const DISCLAIMER_TITLE = 'Before you start';
export const DISCLAIMER_SUBTITLE =
  'cdiskutil frees disk space by permanently deleting worktrees, build folders and Docker data.';
export const DISCLAIMER_LEAD = 'Deletions are permanent.';
export const DISCLAIMER_SAFETY_TITLE = 'How cdiskutil keeps you safe';
export const DISCLAIMER_SAFETY_POINTS = [
  'Nothing is deleted until you review each item and confirm.',
  'Uncommitted or unpushed work needs an explicit override.',
  'Database-looking Docker volumes need a typed confirmation.',
  'Claude can suggest a cleanup plan but can never delete anything.',
] as const;
export const DISCLAIMER_CHECK_LABEL = 'I understand that deleted items cannot be recovered';
export const DISCLAIMER_CONTINUE_LABEL = 'I understand, continue';
export const QUIT_FAILED_TEXT = 'cdiskutil could not quit. Close its window to exit.';

/** The gate has no dismissal: Esc and a browser-forced close are refused (see useDialogFocus). */
const NEVER_CLOSE = (): void => undefined;

function WarningIcon(): ReactNode {
  return (
    <svg
      className={styles.calloutIcon}
      width="22"
      height="22"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M12 3.5 21.2 19.5H2.8Z" />
      <path d="M12 10v4.2M12 17.2h.01" />
    </svg>
  );
}

function CheckIcon(): ReactNode {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="3"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M5 12.5 10 17.5 19 7" />
    </svg>
  );
}

/**
 * The launch disclaimer: a blocking modal shown instead of the app (and before the first-run
 * wizard) until settings.disclaimerAccepted is true. The primary button stays disabled until the
 * box is ticked, then saves the acceptance through settings:set; Quit ends the app. Esc does not
 * dismiss it.
 */
export function DisclaimerGate(): ReactNode {
  const client = useClient();
  const loaded = useSettingsStore((state) => state.loaded);
  const settingsError = useSettingsStore((state) => state.lastError);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const checkboxRef = useRef<HTMLInputElement>(null);
  const titleId = useId();
  const textId = useId();
  const safetyId = useId();
  const [understood, setUnderstood] = useState(false);
  const [busy, setBusy] = useState(false);
  const [quitFailed, setQuitFailed] = useState(false);

  const { onKeyDown, onCancel } = useDialogFocus({
    dialogRef,
    initialFocusRef: checkboxRef,
    canClose: false,
    onClose: NEVER_CLOSE,
  });

  async function accept(): Promise<void> {
    if (!understood || busy) return;
    setBusy(true);
    setQuitFailed(false);
    try {
      // On success the store adopts the saved settings and App swaps this gate for what is next;
      // on failure the store keeps the error, which is shown below.
      await updateSettings(client, { disclaimerAccepted: true });
    } finally {
      setBusy(false);
    }
  }

  async function quit(): Promise<void> {
    setQuitFailed(false);
    const result = await client.systemQuit();
    if (!result.ok) setQuitFailed(true);
  }

  const errorText = quitFailed
    ? QUIT_FAILED_TEXT
    : settingsError
      ? `${loaded ? "Your choice couldn't be saved." : "Settings couldn't be loaded."} ${settingsError.message}`
      : null;

  return (
    <dialog
      ref={dialogRef}
      className={styles.dialog}
      role="alertdialog"
      aria-modal="true"
      aria-labelledby={titleId}
      aria-describedby={textId}
      onKeyDown={onKeyDown}
      onCancel={onCancel}
      onClose={() => {
        // Esc pressed before the page has seen any interaction cannot be cancelled by the browser,
        // so it closes the dialog anyway. The gate is never dismissed that way: open it again.
        const element = dialogRef.current;
        if (element?.isConnected && !element.open) {
          element.showModal();
          checkboxRef.current?.focus();
        }
      }}
    >
      <div className={styles.body}>
        <div className={styles.header}>
          <img className={styles.icon} src={logoMark} alt="" width={88} height={88} />
          <h2 id={titleId} className={styles.title}>
            {DISCLAIMER_TITLE}
          </h2>
          <p className={styles.subtitle}>{DISCLAIMER_SUBTITLE}</p>
        </div>

        <div className={styles.callout}>
          <WarningIcon />
          <div className={styles.calloutBody}>
            <p className={styles.calloutLead}>{DISCLAIMER_LEAD}</p>
            <p id={textId} className={styles.calloutText}>
              {DELETE_DISCLAIMER}
            </p>
          </div>
        </div>

        <div className={styles.safety}>
          <h3 id={safetyId} className={styles.safetyTitle}>
            {DISCLAIMER_SAFETY_TITLE}
          </h3>
          <ul className={styles.safetyList} aria-labelledby={safetyId}>
            {DISCLAIMER_SAFETY_POINTS.map((point) => (
              <li key={point} className={styles.safetyItem}>
                <span className={styles.checkBadge}>
                  <CheckIcon />
                </span>
                <span>{point}</span>
              </li>
            ))}
          </ul>
        </div>

        <label className={cx(styles.ack, understood && styles.ackChecked)}>
          <input
            ref={checkboxRef}
            type="checkbox"
            className={styles.checkbox}
            checked={understood}
            onChange={(event) => {
              setUnderstood(event.target.checked);
            }}
          />
          <span>{DISCLAIMER_CHECK_LABEL}</span>
        </label>

        {errorText ? (
          <p role="alert" className={styles.error}>
            {errorText}
          </p>
        ) : null}
      </div>

      <div className={styles.footer}>
        <button type="button" className={styles.quit} onClick={() => void quit()}>
          Quit
        </button>
        <button
          type="button"
          className={styles.primary}
          disabled={!understood || busy}
          onClick={() => void accept()}
        >
          {DISCLAIMER_CONTINUE_LABEL}
        </button>
      </div>
    </dialog>
  );
}
