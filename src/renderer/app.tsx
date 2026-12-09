import type { ReactNode } from 'react';
import { AppHeader } from './components/app-header';
import { ChatDock } from './components/chat/chat-dock';
import { ConfirmSheetHost } from './components/confirm-sheet/confirm-sheet-host';
import { IpcErrorStates } from './components/ipc-error-states';
import { NoticeBanner } from './components/notice-banner';
import { ScanProgressOverlay } from './components/scan-progress-overlay';
import { Sidebar } from './components/sidebar';
import { DockerScreen } from './screens/docker/docker-screen';
import { OverviewScreen } from './screens/overview/overview-screen';
import { QueueScreen } from './screens/queue/queue-screen';
import { SettingsScreen } from './screens/settings/settings-screen';
import { WorktreesScreen } from './screens/worktrees/worktrees-screen';
import { useScanSubscription } from './state/use-scan-subscription';
import { useSettingsLoader } from './state/settings-store';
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
  useScanSubscription({ autoScan: true });
  const route = useUiStore((state) => state.route);

  return (
    <div className={layout.app}>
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
