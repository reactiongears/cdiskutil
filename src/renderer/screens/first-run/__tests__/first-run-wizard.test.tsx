import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SettingsPatch } from '@shared/contracts';
import { App } from '../../../app';
import { ClientProvider, type CduClient } from '../../../ipc/client';
import { createFakeClient, type FakeClient } from '../../../ipc/fake-client';
import { useScanStore } from '../../../state/scan-store';
import { useSettingsStore } from '../../../state/settings-store';
import { useUiStore } from '../../../state/ui-store';
import { FirstRunWizard } from '../first-run-wizard';
import styles from '../first-run.module.css';

const initialUi = useUiStore.getState();
const initialScan = useScanStore.getState();
const initialSettings = useSettingsStore.getState();

const DEV_ROOT = '/Users/mike/Documents/_dev';
const OTHER_ROOT = '/Users/mike/Projects';

let fake: FakeClient;

beforeEach(() => {
  useUiStore.setState(initialUi, true);
  useScanStore.setState(initialScan, true);
  useSettingsStore.setState(initialSettings, true);
});

afterEach(() => {
  fake.dispose();
});

/** The fake reports firstRunCompleted: true; this one starts a brand-new install. */
function newInstallClient(): CduClient {
  fake = createFakeClient();
  let firstRunCompleted = false;
  let devRoots: string[] = [];
  const view = <T extends object>(value: T): T => ({ ...value, firstRunCompleted, devRoots });
  return {
    ...fake,
    settingsGet: async () => {
      const result = await fake.settingsGet();
      return result.ok ? { ok: true, value: view(result.value) } : result;
    },
    settingsSet: async (patch: SettingsPatch) => {
      if (patch.firstRunCompleted !== undefined) firstRunCompleted = patch.firstRunCompleted;
      if (patch.devRoots !== undefined) devRoots = patch.devRoots;
      const result = await fake.settingsSet(patch);
      return result.ok ? { ok: true, value: view(result.value) } : result;
    },
  };
}

function renderWithClient(client: CduClient, ui: React.ReactNode): ReturnType<typeof render> {
  return render(<ClientProvider client={client}>{ui}</ClientProvider>);
}

async function mountWizard(client: CduClient): Promise<void> {
  const settings = await client.settingsGet();
  if (settings.ok) useSettingsStore.getState().apply(settings.value);
  renderWithClient(client, <FirstRunWizard />);
}

function heading(): HTMLElement {
  return screen.getByRole('heading', { level: 1 });
}

describe('FirstRunWizard', () => {
  it('moves focus to each step heading and works from the keyboard', async () => {
    const user = userEvent.setup();
    await mountWizard(newInstallClient());

    expect(heading()).toHaveTextContent('Welcome to cdiskutil');
    expect(heading()).toHaveFocus();

    // Buttons are reachable with Tab and activated with Enter.
    await user.tab();
    expect(screen.getByRole('button', { name: 'Get started' })).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(heading()).toHaveTextContent('Where do you keep your projects?');
    expect(heading()).toHaveFocus();

    await user.click(screen.getByRole('button', { name: 'Save and continue' }));
    await waitFor(() => {
      expect(heading()).toHaveTextContent('Full Disk Access');
    });
    expect(heading()).toHaveFocus();

    await user.click(screen.getByRole('button', { name: 'Continue without' }));
    expect(heading()).toHaveTextContent('Tools cdiskutil uses');
    expect(heading()).toHaveFocus();

    await user.click(screen.getByRole('button', { name: 'Continue' }));
    expect(heading()).toHaveTextContent('Ready to scan');
    expect(heading()).toHaveFocus();
  });

  it('lists the suggested roots and saves the chosen ones through settings:set', async () => {
    const user = userEvent.setup();
    const client = newInstallClient();
    const settingsSet = vi.spyOn(client, 'settingsSet');
    await mountWizard(client);

    await user.click(screen.getByRole('button', { name: 'Get started' }));
    expect(screen.getByText(DEV_ROOT)).toBeInTheDocument();
    expect(screen.getByText(OTHER_ROOT)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: `Remove ${OTHER_ROOT}` }));
    await user.click(screen.getByRole('button', { name: 'Save and continue' }));

    await waitFor(() => {
      expect(settingsSet).toHaveBeenCalledWith({ devRoots: [DEV_ROOT] });
    });
    expect(useSettingsStore.getState().devRoots).toEqual([DEV_ROOT]);
  });

  it('opens System Settings from the Full Disk Access step', async () => {
    const user = userEvent.setup();
    const client = newInstallClient();
    const open = vi.spyOn(client, 'systemOpenPrivacySettings');
    await mountWizard(client);

    await user.click(screen.getByRole('button', { name: 'Get started' }));
    await user.click(screen.getByRole('button', { name: 'Save and continue' }));
    await user.click(await screen.findByRole('button', { name: 'Open System Settings' }));

    expect(open).toHaveBeenCalledTimes(1);
    expect(await screen.findByRole('button', { name: 'Continue' })).toBeInTheDocument();
  });

  it("'Continue without' skips Full Disk Access and shows git, Docker and Claude status", async () => {
    const user = userEvent.setup();
    const client = newInstallClient();
    const open = vi.spyOn(client, 'systemOpenPrivacySettings');
    await mountWizard(client);

    await user.click(screen.getByRole('button', { name: 'Get started' }));
    await user.click(screen.getByRole('button', { name: 'Save and continue' }));
    await user.click(await screen.findByRole('button', { name: 'Continue without' }));

    expect(open).not.toHaveBeenCalled();
    expect(heading()).toHaveTextContent('Tools cdiskutil uses');
    for (const key of ['git', 'docker', 'claude']) {
      expect(await screen.findByTestId(`tool-${key}`)).toBeInTheDocument();
    }
    expect(within(screen.getByTestId('tool-git')).getByText('2.47.1')).toBeInTheDocument();
    expect(await screen.findByTestId('auth-status')).toHaveTextContent('Signed in to Claude');
  });
});

describe('App with a first-run install', () => {
  it('shows only the wizard, starts no scan, then Start scan scans once and never shows it again', async () => {
    const user = userEvent.setup();
    const client = newInstallClient();
    const scanStart = vi.spyOn(client, 'scanStart');
    const settingsSet = vi.spyOn(client, 'settingsSet');

    const first = renderWithClient(client, <App />);
    // While settings load there is no wizard, and the (not yet styled-in) shell is hidden.
    expect(screen.queryByRole('heading', { name: 'Welcome to cdiskutil' })).not.toBeInTheDocument();
    expect(first.container.firstElementChild?.className).toContain(styles.pending ?? 'missing');

    expect(await screen.findByRole('heading', { name: 'Welcome to cdiskutil' })).toBeVisible();
    expect(screen.queryByRole('complementary', { name: 'Ask Claude' })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Get started' }));
    await user.click(screen.getByRole('button', { name: 'Save and continue' }));
    await user.click(await screen.findByRole('button', { name: 'Continue without' }));
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    expect(scanStart).not.toHaveBeenCalled();
    expect(useScanStore.getState().status).toBe('idle');

    await user.click(screen.getByRole('button', { name: 'Start scan' }));

    await waitFor(() => {
      expect(screen.getByRole('complementary', { name: 'Ask Claude' })).toBeInTheDocument();
    });
    expect(scanStart).toHaveBeenCalledTimes(1);
    expect(scanStart).toHaveBeenCalledWith({ force: true });
    expect(settingsSet).toHaveBeenCalledWith({ firstRunCompleted: true });
    expect(screen.queryByRole('heading', { name: 'Ready to scan' })).not.toBeInTheDocument();
    await waitFor(() => {
      expect(useScanStore.getState().status).toBe('ready');
    });

    // A later launch reads firstRunCompleted: true from settings:get and goes straight to the app.
    first.unmount();
    useSettingsStore.setState(initialSettings, true);
    renderWithClient(client, <App />);
    await waitFor(() => {
      expect(screen.getByRole('complementary', { name: 'Ask Claude' })).toBeInTheDocument();
    });
    expect(screen.queryByRole('heading', { name: 'Welcome to cdiskutil' })).not.toBeInTheDocument();
  });
});
