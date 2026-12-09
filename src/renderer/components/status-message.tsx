import type { ReactNode } from 'react';
import { cx } from './cx';
import styles from './status-message.module.css';

export type StatusVariant = 'empty' | 'error' | 'banner';
export type StatusTone = 'info' | 'warn' | 'error';

export interface StatusAction {
  label: string;
  onClick: () => void;
  /** Accent styling for the recovery action that should stand out. */
  primary?: boolean;
}

export interface StatusMessageProps {
  /** empty: nothing to show yet; error: something failed; banner: a slim strip above content. */
  variant: StatusVariant;
  title: string;
  description?: ReactNode;
  /** Recovery action, e.g. "Rescan" or "Open System Settings". */
  action?: StatusAction;
  secondaryAction?: StatusAction;
  /** Collapsible list under the message, e.g. the folders a scan could not read. */
  details?: { summary: string; items: readonly string[] };
  /** Banner colouring; defaults to info. Ignored for empty and error. */
  tone?: StatusTone;
  /** Renders a Dismiss button when given. */
  onDismiss?: () => void;
}

const TONE_CLASS: Record<StatusTone, string | undefined> = {
  info: styles.toneInfo,
  warn: styles.toneWarn,
  error: styles.toneError,
};

function ActionButton({ action }: { action: StatusAction }): ReactNode {
  return (
    <button
      type="button"
      className={cx(styles.action, action.primary && styles.actionPrimary)}
      onClick={action.onClick}
    >
      {action.label}
    </button>
  );
}

/** One component for the spec's empty, error and banner states (3.5): copy plus a recovery action. */
export function StatusMessage({
  variant,
  title,
  description,
  action,
  secondaryAction,
  details,
  tone = 'info',
  onDismiss,
}: StatusMessageProps): ReactNode {
  const role = variant === 'error' ? 'alert' : variant === 'banner' ? 'status' : undefined;
  return (
    <div
      role={role}
      className={cx(styles.root, styles[variant], variant === 'banner' && TONE_CLASS[tone])}
    >
      <div className={styles.text}>
        <div className={styles.title}>{title}</div>
        {description ? <div className={styles.description}>{description}</div> : null}
        {details && details.items.length > 0 ? (
          <details className={styles.details}>
            <summary>{details.summary}</summary>
            <ul className={styles.detailList}>
              {details.items.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
          </details>
        ) : null}
      </div>
      {action || secondaryAction ? (
        <div className={styles.actions}>
          {action ? <ActionButton action={action} /> : null}
          {secondaryAction ? <ActionButton action={secondaryAction} /> : null}
        </div>
      ) : null}
      {onDismiss ? (
        <button type="button" className={styles.dismiss} aria-label="Dismiss" onClick={onDismiss}>
          <svg
            width="14"
            height="14"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.4"
            aria-hidden="true"
          >
            <path d="M6 6l12 12M18 6L6 18" />
          </svg>
        </button>
      ) : null}
    </div>
  );
}
