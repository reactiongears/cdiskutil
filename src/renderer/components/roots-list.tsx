import { useId, useState, type ReactNode } from 'react';
import { useClient } from '../ipc/client';
import styles from './roots-list.module.css';

export interface RootsListProps {
  title: string;
  description?: string;
  /** Shown instead of the list while there are no entries. */
  emptyText: string;
  paths: readonly string[];
  /** Receives the full next list after an add or remove. */
  onChange: (paths: string[]) => void | Promise<void>;
}

/** An editable list of folders: add through the native picker (dialog:pickDirectory), or remove. */
export function RootsList({
  title,
  description,
  emptyText,
  paths,
  onChange,
}: RootsListProps): ReactNode {
  const client = useClient();
  const headingId = useId();
  const [picking, setPicking] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function add(): Promise<void> {
    setPicking(true);
    setError(null);
    try {
      const result = await client.dialogPickDirectory();
      if (!result.ok) {
        setError(result.error.message);
        return;
      }
      const picked = result.value.path;
      // A cancelled dialog (null) or an already-listed folder changes nothing.
      if (picked === null || paths.includes(picked)) return;
      await onChange([...paths, picked]);
    } finally {
      setPicking(false);
    }
  }

  return (
    <section className={styles.root} aria-labelledby={headingId}>
      <div className={styles.head}>
        <div className={styles.headText}>
          <h3 id={headingId} className={styles.title}>
            {title}
          </h3>
          {description ? <p className={styles.description}>{description}</p> : null}
        </div>
        <button type="button" className={styles.add} disabled={picking} onClick={() => void add()}>
          Add folder
        </button>
      </div>
      {paths.length === 0 ? (
        <p className={styles.empty}>{emptyText}</p>
      ) : (
        <ul className={styles.list}>
          {paths.map((path) => (
            <li key={path} className={styles.item}>
              <span className={styles.path}>{path}</span>
              <button
                type="button"
                className={styles.remove}
                aria-label={`Remove ${path}`}
                onClick={() => void onChange(paths.filter((entry) => entry !== path))}
              >
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}
      {error ? (
        <p role="alert" className={styles.error}>
          {error}
        </p>
      ) : null}
    </section>
  );
}
