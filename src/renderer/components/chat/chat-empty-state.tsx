import type { ReactNode } from 'react';
import type { ToolStatus } from '@shared/contracts';
import { agentUnavailableCopy } from '../agent-copy';
import styles from './chat.module.css';

export const SUGGESTIONS = [
  'What can I delete safely?',
  'What takes up the most space?',
  'Which worktrees have I not touched in a month?',
] as const;

/** ok: chat works; checking: auth not known yet; expired: signed in once, session now rejected. */
export type ChatAccess = 'checking' | 'ok' | 'signed_out' | 'expired' | 'unavailable';

export interface AccessNoticeProps {
  access: Exclude<ChatAccess, 'ok' | 'checking'>;
  onRetry: () => void;
  /** The claude entry of tools:status, when known; picks the "unavailable" wording. */
  claude?: ToolStatus | null;
}

const UNAVAILABLE_FALLBACK =
  'Chat is unavailable right now. Check that Claude Code (the `claude` CLI) is installed and up to date.';

/** Renders `code` spans inside a plain string. */
function withCode(text: string): ReactNode[] {
  return text.split('`').map((part, i) => (i % 2 === 1 ? <code key={i}>{part}</code> : part));
}

/** Copy for every state where chat cannot be used; the input stays disabled meanwhile. */
export function AccessNotice({ access, onRetry, claude = null }: AccessNoticeProps): ReactNode {
  return (
    <div className={styles.notice}>
      {access === 'signed_out' ? (
        <p>
          Sign in to use chat: run <code>claude</code> in Terminal and log in.
        </p>
      ) : null}
      {access === 'expired' ? (
        <p>
          Your Claude sign-in expired: run <code>claude</code> in Terminal and log in again.
        </p>
      ) : null}
      {access === 'unavailable' ? (
        <p>{withCode(agentUnavailableCopy(claude, UNAVAILABLE_FALLBACK))}</p>
      ) : null}
      <button type="button" className={styles.secondary} onClick={onRetry}>
        Check again
      </button>
    </div>
  );
}

export interface ChatEmptyStateProps {
  access: ChatAccess;
  onPick: (text: string) => void;
  onRetry: () => void;
  claude?: ToolStatus | null;
}

/** Shown before the first message: suggestion chips, or the reason chat is unavailable. */
export function ChatEmptyState({
  access,
  onPick,
  onRetry,
  claude = null,
}: ChatEmptyStateProps): ReactNode {
  return (
    <div className={styles.empty}>
      <p className={styles.emptyLead}>
        Ask about your worktrees and Docker items. Claude can build a cleanup plan, and you decide
        whether anything is deleted.
      </p>
      {access === 'ok' ? (
        <ul className={styles.chips} aria-label="Suggested questions">
          {SUGGESTIONS.map((suggestion) => (
            <li key={suggestion}>
              <button
                type="button"
                className={styles.chip}
                onClick={() => {
                  onPick(suggestion);
                }}
              >
                {suggestion}
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      {access !== 'ok' && access !== 'checking' ? (
        <AccessNotice access={access} onRetry={onRetry} claude={claude} />
      ) : null}
    </div>
  );
}
