import type { ReactNode } from 'react';
import { useUiStore } from '../state/ui-store';
import { StatusMessage } from './status-message';
import styles from './notice-banner.module.css';

/** Renders uiStore.notices as dismissible banners; dismissing removes the notice from the store. */
export function NoticeBanner(): ReactNode {
  const notices = useUiStore((state) => state.notices);
  const dismissNotice = useUiStore((state) => state.dismissNotice);
  if (notices.length === 0) return null;
  return (
    <div className={styles.stack}>
      {notices.map((notice) => (
        <StatusMessage
          key={notice.id}
          variant="banner"
          title={notice.text}
          onDismiss={() => {
            dismissNotice(notice.id);
          }}
        />
      ))}
    </div>
  );
}
