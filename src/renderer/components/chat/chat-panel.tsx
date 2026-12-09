import type { ReactNode } from 'react';
import styles from './chat-panel.module.css';

// Stub from CDU007: the chat feature replaces this file. The dock (chat-dock.tsx) keeps one
// instance mounted across navigation, so state kept here survives route changes.
export function ChatPanel(): ReactNode {
  return (
    <div className={styles.panel}>
      <div className={styles.header}>
        <svg
          width="18"
          height="18"
          viewBox="0 0 24 24"
          fill="none"
          stroke="#e8956f"
          strokeWidth="2"
          aria-hidden="true"
        >
          <path d="M12 3v18M3 12h18M5.6 5.6l12.8 12.8M18.4 5.6L5.6 18.4" />
        </svg>
        <h2 className={styles.title}>Ask Claude</h2>
        <span className={styles.note}>Your Claude subscription</span>
      </div>
      <div className={styles.body}>Chat arrives here.</div>
    </div>
  );
}
