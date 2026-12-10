import type { ReactNode } from 'react';
import { AppHeader } from './components/app-header';
import { ChatDock } from './components/chat/chat-dock';
import { cx } from './components/cx';
import { ConfirmSheetHost } from './components/confirm-sheet/confirm-sheet-host';
import { DisclaimerGate } from './components/disclaimer-gate';
import { IpcErrorStates } from './components/ipc-error-states';
import { NoticeBanner } from './components/notice-banner';
import { ScanProgressOverlay } from './components/scan-progress-overlay';
import { Sidebar } from './components/sidebar';
import { DockerScreen } from './screens/docker/docker-screen';
import { FirstRunWizard } from './screens/first-run/first-run-wizard';
import firstRun from './screens/first-run/first-run.module.css';
import { OverviewScreen } from './screens/overview/overview-screen';
import { QueueScreen } from './screens/queue/queue-screen';
import { SettingsScreen } from './screens/settings/settings-screen';
import { WorktreesScreen } from './screens/worktrees/worktrees-screen';
import { useScanSubscription } from './state/use-scan-subscription';
import { useSettingsLoader, useSettingsStore } from './state/settings-store';
import { useUiStore, type Route } from './state/ui-store';
import layout from './styles/layout.module.css';

function Screen({ route }: { route: Route }): ReactNode {
  switch (route) {
    case 'worktrees':
      return <WorktreesScreen />;
    case 'docker':
      return <DockerScreen />;
    case 'queue':
      return <QueueScreen />;
    case 'settings':
      return <SettingsScreen />;
    // 'welcome' has no screen yet (first-run flow); Overview is the safe landing page.
    case 'welcome':
    case 'main':
      return <OverviewScreen />;
  }
}

/**
 * The shell: header, sidebar, router and the docked chat. The chat dock sits beside the router
 * (not inside it), so route changes never remount it. Must render inside a ClientProvider.
 */
export function App(): ReactNode {
  useSettingsLoader();
  const settingsLoaded = useSettingsStore((state) => state.loaded);
  const settingsFailed = useSettingsStore((state) => state.lastError !== null);
  const disclaimerAccepted = useSettingsStore((state) => state.disclaimerAccepted);
  const firstRunCompleted = useSettingsStore((state) => state.firstRunCompleted);
  // No launch scan until settings are known, the disclaimer is accepted and the wizard is done.
  useScanSubscription({ autoScan: settingsLoaded && disclaimerAccepted && firstRunCompleted });
  const route = useUiStore((state) => state.route);

  // Until settings:get answers, the shell stays mounted but invisible (no gate/wizard/app flash).
  const pending = !settingsLoaded && !settingsFailed;
  // The delete disclaimer comes before everything else, the first-run wizard included. It fails
  // closed: when settings could not be read, acceptance is unknown, so the user is asked again.
  if (!pending && !disclaimerAccepted) return <DisclaimerGate />;
  if (settingsLoaded && !firstRunCompleted) return <FirstRunWizard />;

  return (
    <div className={cx(layout.app, pending && firstRun.pending)}>
      <AppHeader />
      <div className={layout.body}>
        <Sidebar />
        <main className={layout.main}>
          <IpcErrorStates />
          <NoticeBanner />
          <div className={layout.content}>
            <Screen route={route} />
          </div>
        </main>
        <ChatDock />
      </div>
      <ScanProgressOverlay />
      <ConfirmSheetHost />
    </div>
  );
}
