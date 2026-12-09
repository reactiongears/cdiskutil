import type { ReactNode } from 'react';
import styles from '../../styles/layout.module.css';

// Stub from CDU007: the screen's own feature replaces this file's body.
export function QueueScreen(): ReactNode {
  return (
    <section className={styles.screen} aria-labelledby="screen-title">
      <h1 id="screen-title" className={styles.screenTitle}>
        Cleanup queue
      </h1>
      <p className={styles.screenHint}>
        Queued items and the Review and delete action arrive here.
      </p>
    </section>
  );
}
