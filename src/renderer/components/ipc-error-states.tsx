import type { ReactNode } from 'react';
import { useClient } from '../ipc/client';
import { useScanStore } from '../state/scan-store';
import { loadSettings, useSettingsStore } from '../state/settings-store';
import { StatusMessage } from './status-message';
import styles from './notice-banner.module.css';

/**
 * Error states for IPC failures the whole app depends on: a failed scan (not a cancel, which has
 * its own notice) and settings that could not be loaded. Each carries a recovery action.
 */
export function IpcErrorStates(): ReactNode {
  const client = useClient();
  const scanError = useScanStore((state) =>
    state.status === 'failed' && state.lastError?.code !== 'CANCELLED' ? state.lastError : null,
  );
  const settingsError = useSettingsStore((state) => state.lastError);
  if (!scanError && !settingsError) return null;

  const rescan = (): void => {
    void client.scanStart({ force: true }).then((outcome) => {
      const scan = useScanStore.getState();
      if (!outcome.ok) scan.setError(outcome.error);
      else if (outcome.value.status !== 'cached') scan.setStarting();
    });
  };

  return (
    <div className={styles.stack}>
      {scanError ? (
        <StatusMessage
          variant="error"
          title="The scan didn't finish"
          description={`${scanError.message} Any results already on screen are from the last good scan.`}
          action={{ label: 'Rescan', onClick: rescan, primary: true }}
        />
      ) : null}
      {settingsError ? (
        <StatusMessage
          variant="error"
          title="Settings couldn't be loaded"
          description={settingsError.message}
          action={{
            label: 'Try again',
            onClick: () => {
              void loadSettings(client);
            },
            primary: true,
          }}
        />
      ) : null}
    </div>
  );
}
