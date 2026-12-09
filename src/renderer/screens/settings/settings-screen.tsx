import type { ReactNode } from 'react';
import styles from '../../styles/layout.module.css';

// Stub from CDU007: the screen's own feature replaces this file's body.
export function SettingsScreen(): ReactNode {
  return (
    <section className={styles.screen} aria-labelledby="screen-title">
      <h1 id="screen-title" className={styles.screenTitle}>
        Settings
      </h1>
      <p className={styles.screenHint}>Dev roots, stale threshold and Claude status arrive here.</p>
    </section>
  );
}
