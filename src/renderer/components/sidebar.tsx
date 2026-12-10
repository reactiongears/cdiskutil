import type { ReactNode } from 'react';
import { useScanStore } from '../state/scan-store';
import { useUiStore, type Route } from '../state/ui-store';
import { cx } from './cx';
import styles from './sidebar.module.css';

interface NavItem {
  route: Route;
  label: string;
  icon: ReactNode;
}

function Icon({ children }: { children: ReactNode }): ReactNode {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      aria-hidden="true"
    >
      {children}
    </svg>
  );
}

/** 'main' is the Overview screen; the route names are shared with uiStore. */
export const NAV_ITEMS: readonly NavItem[] = [
  {
    route: 'main',
    label: 'Overview',
    icon: (
      <Icon>
        <circle cx="12" cy="12" r="9" />
        <path d="M12 3v9h9" />
      </Icon>
    ),
  },
  {
    route: 'worktrees',
    label: 'Worktrees',
    icon: (
      <Icon>
        <circle cx="6" cy="5" r="2" />
        <circle cx="6" cy="19" r="2" />
        <circle cx="18" cy="8" r="2" />
        <path d="M6 7v10M18 10c0 4-6 3-12 7" />
      </Icon>
    ),
  },
  {
    route: 'docker',
    label: 'Docker',
    icon: (
      <Icon>
        <rect x="3" y="10" width="18" height="9" rx="2" />
        <path d="M7 10V6h4v4M11 10V6h4v4" />
      </Icon>
    ),
  },
  {
    route: 'queue',
    label: 'Cleanup queue',
    icon: (
      <Icon>
        <path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13" />
      </Icon>
    ),
  },
  {
    route: 'settings',
    label: 'Settings',
    icon: (
      <Icon>
        <circle cx="12" cy="12" r="3" />
        <path d="M12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1M5.6 18.4l2.1-2.1M16.3 7.7l2.1-2.1" />
      </Icon>
    ),
  },
];

export function Sidebar(): ReactNode {
  const route = useUiStore((state) => state.route);
  const setRoute = useUiStore((state) => state.setRoute);
  const queueCount = useUiStore((state) => state.cleanupQueue.size);
  const worktreeCount = useScanStore((state) => state.result?.worktrees.length ?? null);
  const dockerCount = useScanStore((state) => state.result?.dockerItems.length ?? null);

  const counts: Partial<Record<Route, number | null>> = {
    worktrees: worktreeCount,
    docker: dockerCount,
    queue: queueCount,
  };

  return (
    <nav aria-label="Sections" className={styles.nav}>
      {NAV_ITEMS.map((item) => {
        const count = counts[item.route];
        const active = route === item.route;
        return (
          <button
            key={item.route}
            type="button"
            className={cx(styles.item, active && styles.active)}
            aria-current={active ? 'page' : undefined}
            onClick={() => {
              setRoute(item.route);
            }}
          >
            {item.icon}
            {item.label}{' '}
            {count !== null && count !== undefined ? (
              <span
                className={cx(
                  styles.count,
                  item.route === 'queue' && count > 0 && styles.queueCount,
                )}
              >
                {count}
              </span>
            ) : null}
          </button>
        );
      })}
    </nav>
  );
}
