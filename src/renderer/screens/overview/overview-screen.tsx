import type { ReactNode } from 'react';
import styles from '../../styles/layout.module.css';

// Stub from CDU007: the screen's own feature replaces this file's body.
export function OverviewScreen(): ReactNode {
  return (
    <section className={styles.screen} aria-labelledby="screen-title">
      <h1 id="screen-title" className={styles.screenTitle}>
        Overview
      </h1>
      <p className={styles.screenHint}>The sunburst, legend and summary tiles arrive here.</p>
    </section>
  );
}
