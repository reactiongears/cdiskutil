import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CduClient } from '../../../ipc/client';
import { ClientProvider } from '../../../ipc/client';
import { createFakeClient, type FakeClient } from '../../../ipc/fake-client';
import type { FakeClientOptions } from '../../../ipc/scenarios';
import { loadSettings, useSettingsStore } from '../../../state/settings-store';
import { SettingsScreen } from '../settings-screen';
import { isGitTooOld } from '../tools-status';

const initialSettings = useSettingsStore.getState();

let fake: FakeClient;

beforeEach(() => {
  useSettingsStore.setState(initialSettings, true);
  fake = createFakeClient();
});

afterEach(() => {
  fake.dispose();
});

async function mount(
  options: FakeClientOptions = {},
  override: Partial<CduClient> = {},
): Promise<CduClient> {
  fake.dispose();
  fake = createFakeClient(options);
  const client: CduClient = { ...fake, ...override };
  await loadSettings(client);
  render(
    <ClientProvider client={client}>
      <SettingsScreen />
    </ClientProvider>,
  );
  return client;
}

describe('SettingsScreen', () => {
  it('adds a root from the picker result and saves it', async () => {
    const client = await mount({ pickDirectory: '/Users/mike/Projects' });
    const setSpy = vi.spyOn(client, 'settingsSet');
    const user = userEvent.setup();
    const [addDevRoot] = screen.getAllByRole('button', { name: 'Add folder' });
    await user.click(addDevRoot!);
    await waitFor(() =>
      expect(useSettingsStore.getState().devRoots).toContain('/Users/mike/Projects'),
    );
    expect(setSpy).toHaveBeenCalledWith({
      devRoots: ['/Users/mike/Documents/_dev', '/Users/mike/Projects'],
    });
    expect(screen.getByText('/Users/mike/Projects')).toBeInTheDocument();
  });

  it('changes nothing when the picker is cancelled', async () => {
    const client = await mount({ pickDirectory: null });
    const setSpy = vi.spyOn(client, 'settingsSet');
    const user = userEvent.setup();
    const [addDevRoot] = screen.getAllByRole('button', { name: 'Add folder' });
    await user.click(addDevRoot!);
    await waitFor(() => expect(addDevRoot).toBeEnabled());
    expect(setSpy).not.toHaveBeenCalled();
    expect(useSettingsStore.getState().devRoots).toEqual(['/Users/mike/Documents/_dev']);
  });

  it('removes a root through settings:set', async () => {
    const client = await mount();
    const setSpy = vi.spyOn(client, 'settingsSet');
    await userEvent.click(
      screen.getByRole('button', { name: 'Remove /Users/mike/Documents/_dev' }),
    );
    await waitFor(() => expect(useSettingsStore.getState().devRoots).toEqual([]));
    expect(setSpy).toHaveBeenCalledWith({ devRoots: [] });
  });

  it('shows an inline error for an invalid stale threshold and does not send it', async () => {
    const client = await mount();
    const setSpy = vi.spyOn(client, 'settingsSet');
    const user = userEvent.setup();
    const input = screen.getByLabelText('Stale threshold (days)');
    for (const bad of ['0', '366', 'abc', '1.5', '']) {
      await user.clear(input);
      if (bad) await user.type(input, bad);
      await user.click(screen.getByRole('button', { name: 'Save' }));
      expect(screen.getByRole('alert')).toHaveTextContent(
        'Enter a whole number of days from 1 to 365.',
      );
      expect(input).toHaveAttribute('aria-invalid', 'true');
    }
    expect(setSpy).not.toHaveBeenCalled();
    expect(useSettingsStore.getState().staleDays).toBe(14);
  });

  it('saves a valid stale threshold and clears the error', async () => {
    const client = await mount();
    const setSpy = vi.spyOn(client, 'settingsSet');
    const user = userEvent.setup();
    const input = screen.getByLabelText('Stale threshold (days)');
    await user.clear(input);
    await user.type(input, '0');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(screen.getByRole('alert')).toBeInTheDocument();
    await user.clear(input);
    await user.type(input, '30');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(useSettingsStore.getState().staleDays).toBe(30));
    expect(setSpy).toHaveBeenCalledExactlyOnceWith({ staleDays: 30 });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('persists the summary toggle and reflects the returned settings', async () => {
    const client = await mount();
    const setSpy = vi.spyOn(client, 'settingsSet');
    const toggle = screen.getByRole('checkbox', { name: 'Generate summaries automatically' });
    expect(toggle).toBeChecked();
    expect(screen.getByText(/Summaries use your Claude subscription quota/)).toBeInTheDocument();
    await userEvent.click(toggle);
    await waitFor(() => expect(toggle).not.toBeChecked());
    expect(setSpy).toHaveBeenCalledWith({ summaryAutoGenerate: false });
    expect(useSettingsStore.getState().summaryAutoGenerate).toBe(false);
  });

  it('shows the signed-in state', async () => {
    await mount();
    expect(await screen.findByText('Signed in to Claude.')).toBeInTheDocument();
  });

  it('shows the sign-in copy when signed out', async () => {
    await mount({ auth: 'signed_out' });
    expect(
      await screen.findByText('Sign in to see summaries: run `claude` in Terminal and log in'),
    ).toBeInTheDocument();
  });

  it('shows each tool with its resolved path and version', async () => {
    await mount();
    const git = await screen.findByTestId('tool-git');
    expect(within(git).getByText('2.47.1')).toBeInTheDocument();
    expect(within(git).getByText('/usr/bin/git')).toBeInTheDocument();
    const docker = screen.getByTestId('tool-docker');
    expect(within(docker).getByText('27.4.0')).toBeInTheDocument();
    expect(within(docker).getByText('/usr/local/bin/docker')).toBeInTheDocument();
    const claude = screen.getByTestId('tool-claude');
    expect(within(claude).getByText('2.1.400')).toBeInTheDocument();
    expect(within(claude).getByText('/usr/local/bin/claude')).toBeInTheDocument();
    expect(screen.queryByText(/squash-merge detection is off/)).not.toBeInTheDocument();
    expect(screen.queryByText(/older than the Claude Agent SDK/)).not.toBeInTheDocument();
  });

  it('notes a missing tool', async () => {
    await mount({ docker: 'not_installed' });
    const docker = await screen.findByTestId('tool-docker');
    expect(within(docker).getByText('Not found')).toBeInTheDocument();
  });

  it('notes that squash detection is off for git older than 2.38, and an incompatible claude', async () => {
    const base = createFakeClient();
    const status = await base.toolsStatus();
    base.dispose();
    if (!status.ok) throw new Error('fake tools:status failed');
    await mount(
      {},
      {
        toolsStatus: () =>
          Promise.resolve({
            ok: true as const,
            value: {
              ...status.value,
              git: { ...status.value.git, version: '2.37.1' },
              claude: {
                ...status.value.claude,
                version: '2.1.300',
                compatible: false,
                requiredVersion: '2.1.311',
              },
            },
          }),
      },
    );
    const git = await screen.findByTestId('tool-git');
    expect(within(git).getByText(/squash-merge detection is off/)).toBeInTheDocument();
    const claude = screen.getByTestId('tool-claude');
    expect(
      within(claude).getByText(/older than cdiskutil supports \(needs 2\.1\.311/),
    ).toBeInTheDocument();
  });

  it('notes a claude between the required and recommended versions without blocking', async () => {
    const base = createFakeClient();
    const status = await base.toolsStatus();
    base.dispose();
    if (!status.ok) throw new Error('fake tools:status failed');
    await mount(
      {},
      {
        toolsStatus: () =>
          Promise.resolve({
            ok: true as const,
            value: {
              ...status.value,
              claude: { ...status.value.claude, version: '2.1.320', compatible: true },
            },
          }),
      },
    );
    const claude = await screen.findByTestId('tool-claude');
    expect(within(claude).getByText(/older than the recommended 2\.1\.337/)).toBeInTheDocument();
    expect(within(claude).queryByText(/older than cdiskutil supports/)).not.toBeInTheDocument();
  });

  it('shows no claude note when it is at or above the recommended version', async () => {
    await mount({});
    const claude = await screen.findByTestId('tool-claude');
    expect(within(claude).queryByText(/older than/)).not.toBeInTheDocument();
  });
});

describe('isGitTooOld', () => {
  it.each([
    ['2.37.9', true],
    ['2.38.0', false],
    ['2.47.1', false],
    ['1.9.5', true],
    ['3.0.0', false],
    ['2.39.5 (Apple Git-154)', false],
    ['unparseable', false],
    [null, false],
  ])('%s -> %s', (version, expected) => {
    expect(isGitTooOld(version)).toBe(expected);
  });
});
