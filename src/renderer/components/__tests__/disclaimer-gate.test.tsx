import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DELETE_DISCLAIMER } from '@shared/contracts';
import { App } from '../../app';
import { ClientProvider } from '../../ipc/client';
import { createFakeClient, type FakeClient } from '../../ipc/fake-client';
import { useScanStore } from '../../state/scan-store';
import { useSettingsStore } from '../../state/settings-store';
import { useUiStore } from '../../state/ui-store';
import {
  DISCLAIMER_CHECK_LABEL,
  DISCLAIMER_CONTINUE_LABEL,
  DISCLAIMER_LEAD,
  DISCLAIMER_SAFETY_POINTS,
  DISCLAIMER_SAFETY_TITLE,
  DISCLAIMER_SUBTITLE,
  DISCLAIMER_TITLE,
  QUIT_FAILED_TEXT,
} from '../disclaimer-gate';
import styles from '../disclaimer-gate.module.css';

const initialUi = useUiStore.getState();
const initialScan = useScanStore.getState();
const initialSettings = useSettingsStore.getState();

let client: FakeClient;

beforeEach(() => {
  useUiStore.setState(initialUi, true);
  useScanStore.setState(initialScan, true);
  useSettingsStore.setState(initialSettings, true);
});

afterEach(() => {
  client.dispose();
  vi.restoreAllMocks();
});

/** A fake whose settings say the disclaimer is not accepted yet (the default fake says it is). */
function makeClient(options: Parameters<typeof createFakeClient>[0] = {}): void {
  client = createFakeClient({ disclaimerAccepted: false, ...options });
}

function mountApp(): void {
  render(
    <ClientProvider client={client}>
      <App />
    </ClientProvider>,
  );
}

function renderApp(options: Parameters<typeof createFakeClient>[0] = {}): void {
  makeClient(options);
  mountApp();
}

const gate = (): HTMLElement => screen.getByRole('alertdialog');
const checkbox = (): HTMLElement => screen.getByRole('checkbox', { name: DISCLAIMER_CHECK_LABEL });
const continueButton = (): HTMLElement =>
  screen.getByRole('button', { name: DISCLAIMER_CONTINUE_LABEL });
const quitButton = (): HTMLElement => screen.getByRole('button', { name: 'Quit' });
const shell = (): HTMLElement | null => screen.queryByRole('complementary', { name: 'Ask Claude' });

/** The launch scan that follows revealing the app settles before the test ends. */
async function scanSettled(): Promise<void> {
  await waitFor(() => {
    expect(useScanStore.getState().status).toBe('ready');
  });
}

describe('the launch disclaimer gate', () => {
  it('is a blocking alert dialog, shown alone and before any scan', async () => {
    renderApp();
    const scanStart = vi.spyOn(client, 'scanStart');

    await screen.findByRole('alertdialog');
    expect(gate()).toHaveAttribute('open');
    expect(gate()).toHaveAttribute('aria-modal', 'true');
    expect(gate()).toHaveAccessibleName(DISCLAIMER_TITLE);
    expect(DISCLAIMER_TITLE).toBe('Before you start');
    expect(gate()).toHaveAccessibleDescription(DELETE_DISCLAIMER);
    expect(within(gate()).getByText(DELETE_DISCLAIMER)).toBeVisible();
    expect(DISCLAIMER_CHECK_LABEL).toBe('I understand that deleted items cannot be recovered');

    // Nothing of the app is mounted behind it, and nothing has started scanning.
    expect(screen.queryByRole('navigation', { name: 'Sections' })).not.toBeInTheDocument();
    expect(shell()).not.toBeInTheDocument();
    expect(scanStart).not.toHaveBeenCalled();
    // The CSP forbids inline styles: the gate is styled by its CSS module only.
    expect(document.querySelectorAll('[style]')).toHaveLength(0);
  });

  it('starts with focus on the checkbox and keeps the primary button disabled until it is ticked', async () => {
    const user = userEvent.setup();
    renderApp();
    await screen.findByRole('alertdialog');
    const settingsSet = vi.spyOn(client, 'settingsSet');

    expect(checkbox()).toHaveFocus();
    expect(checkbox()).not.toBeChecked();
    expect(continueButton()).toBeDisabled();
    await user.click(continueButton());
    expect(settingsSet).not.toHaveBeenCalled();

    await user.click(checkbox());
    expect(checkbox()).toBeChecked();
    expect(continueButton()).toBeEnabled();

    await user.click(checkbox());
    expect(continueButton()).toBeDisabled();
  });

  it('is not dismissed by Esc, whether as a key press, a cancel or a forced close', async () => {
    const user = userEvent.setup();
    renderApp();
    await screen.findByRole('alertdialog');

    await user.keyboard('{Escape}');
    expect(gate()).toHaveAttribute('open');
    expect(checkbox()).toHaveFocus();
    // fireEvent returns false when the handler called preventDefault: Esc does nothing by default.
    expect(fireEvent.keyDown(checkbox(), { key: 'Escape' })).toBe(false);

    // The native cancel request (what Esc sends a showModal() dialog) is refused too.
    const cancelled = fireEvent(gate(), new Event('cancel', { cancelable: true }));
    expect(cancelled).toBe(false);
    expect(gate()).toHaveAttribute('open');

    // A browser may close the dialog on Esc anyway (no user interaction yet): it opens again.
    await user.tab();
    expect(quitButton()).toHaveFocus();
    act(() => {
      (gate() as HTMLDialogElement).close();
    });
    expect(gate()).toHaveAttribute('open');
    expect(checkbox()).toHaveFocus();
  });

  it('traps Tab and Shift+Tab inside the dialog', async () => {
    const user = userEvent.setup();
    renderApp();
    await screen.findByRole('alertdialog');

    // The primary button is disabled, so the loop is checkbox -> Quit -> checkbox.
    expect(checkbox()).toHaveFocus();
    await user.tab();
    expect(quitButton()).toHaveFocus();
    await user.tab();
    expect(checkbox()).toHaveFocus();
    await user.tab({ shift: true });
    expect(quitButton()).toHaveFocus();

    // Once the primary button is enabled it joins the loop, last.
    await user.click(checkbox());
    await user.tab();
    expect(quitButton()).toHaveFocus();
    await user.tab();
    expect(continueButton()).toHaveFocus();
    await user.tab();
    expect(checkbox()).toHaveFocus();
    await user.tab({ shift: true });
    expect(continueButton()).toHaveFocus();
  });

  it('saves the acceptance through settings:set and reveals the app, scanning only then', async () => {
    const user = userEvent.setup();
    renderApp();
    await screen.findByRole('alertdialog');
    const settingsSet = vi.spyOn(client, 'settingsSet');
    const scanStart = vi.spyOn(client, 'scanStart');

    await user.click(checkbox());
    await user.click(continueButton());

    await waitFor(() => {
      expect(shell()).toBeInTheDocument();
    });
    expect(settingsSet).toHaveBeenCalledTimes(1);
    expect(settingsSet).toHaveBeenCalledWith({ disclaimerAccepted: true });
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(useSettingsStore.getState().disclaimerAccepted).toBe(true);
    await waitFor(() => {
      expect(scanStart).toHaveBeenCalledWith({ force: false });
    });
    await scanSettled();
  });

  it('is followed by the first-run wizard on a new install, which it never skips', async () => {
    const user = userEvent.setup();
    makeClient();
    await client.settingsSet({ firstRunCompleted: false });
    mountApp();
    const scanStart = vi.spyOn(client, 'scanStart');

    // The gate is first: the wizard is not behind it, not even for a moment.
    await screen.findByRole('alertdialog');
    expect(screen.queryByRole('heading', { name: 'Welcome to cdiskutil' })).not.toBeInTheDocument();

    await user.click(checkbox());
    await user.click(continueButton());

    expect(await screen.findByRole('heading', { name: 'Welcome to cdiskutil' })).toBeVisible();
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(scanStart).not.toHaveBeenCalled();
  });

  it('is not shown once the disclaimer is accepted', async () => {
    renderApp({ disclaimerAccepted: true });

    await waitFor(() => {
      expect(shell()).toBeInTheDocument();
    });
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    await scanSettled();
  });

  it('is not shown by the default fake, so unrelated tests never meet it', async () => {
    client = createFakeClient();
    mountApp();
    await waitFor(() => {
      expect(shell()).toBeInTheDocument();
    });
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    await scanSettled();
  });

  it('keeps the gate, says why and lets the user try again when saving fails', async () => {
    const user = userEvent.setup();
    renderApp();
    await screen.findByRole('alertdialog');
    vi.spyOn(client, 'settingsSet').mockResolvedValueOnce({
      ok: false,
      error: { code: 'INTERNAL', message: 'The settings database is locked.' },
    });

    await user.click(checkbox());
    await user.click(continueButton());

    expect(await screen.findByRole('alert')).toHaveTextContent(
      "Your choice couldn't be saved. The settings database is locked.",
    );
    expect(gate()).toBeInTheDocument();
    expect(shell()).not.toBeInTheDocument();
    await waitFor(() => {
      expect(continueButton()).toBeEnabled();
    });

    await user.click(continueButton());
    await waitFor(() => {
      expect(shell()).toBeInTheDocument();
    });
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    await scanSettled();
  });

  it('fails closed: when settings cannot be loaded it asks, and accepting retries the save', async () => {
    const user = userEvent.setup();
    makeClient({ disclaimerAccepted: true });
    vi.spyOn(client, 'settingsGet').mockResolvedValue({
      ok: false,
      error: { code: 'INTERNAL', message: 'settingsGet did not complete.' },
    });
    mountApp();

    await screen.findByRole('alertdialog');
    expect(screen.getByRole('alert')).toHaveTextContent(
      "Settings couldn't be loaded. settingsGet did not complete.",
    );
    expect(shell()).not.toBeInTheDocument();

    await user.click(checkbox());
    await user.click(continueButton());
    await waitFor(() => {
      expect(shell()).toBeInTheDocument();
    });
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    await scanSettled();
  });
});

describe('the gate content', () => {
  it('opens with the decorative logo mark over the title and what the app does', async () => {
    renderApp();
    await screen.findByRole('alertdialog');

    // The vector mark (a transparent block "C", no tile), not a raster app icon.
    const icon = gate().querySelector('img');
    expect(icon).not.toBeNull();
    // Decorative: an empty alt keeps it out of the accessibility tree.
    expect(icon).toHaveAttribute('alt', '');
    expect(within(gate()).queryByRole('img')).not.toBeInTheDocument();
    expect(icon).toHaveAttribute('width', '88');
    expect(icon?.getAttribute('src')).toMatch(/logo-mark.*\.svg$/);

    const title = within(gate()).getByRole('heading', { level: 2, name: 'Before you start' });
    expect(DISCLAIMER_TITLE).toBe('Before you start');
    // The icon comes first, then the title, then the subtitle.
    expect(icon?.compareDocumentPosition(title)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(DISCLAIMER_SUBTITLE).toBe(
      'cdiskutil frees disk space by permanently deleting worktrees, build folders and Docker data.',
    );
    const subtitle = within(gate()).getByText(DISCLAIMER_SUBTITLE);
    expect(title.compareDocumentPosition(subtitle)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  it('leads the warning with "Deletions are permanent." above the exact disclaimer', async () => {
    renderApp();
    await screen.findByRole('alertdialog');

    expect(DISCLAIMER_LEAD).toBe('Deletions are permanent.');
    const lead = within(gate()).getByText('Deletions are permanent.');
    const text = within(gate()).getByText(DELETE_DISCLAIMER);
    expect(lead.compareDocumentPosition(text)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(lead.parentElement).toBe(text.parentElement);
    // Its icon is decorative, and the dialog is still described by the disclaimer alone.
    expect(lead.parentElement?.parentElement?.querySelector('svg')).toHaveAttribute(
      'aria-hidden',
      'true',
    );
    expect(gate()).toHaveAccessibleDescription(DELETE_DISCLAIMER);
  });

  it('lists the four ways cdiskutil keeps the user safe, each with a decorative check', async () => {
    renderApp();
    await screen.findByRole('alertdialog');

    expect(DISCLAIMER_SAFETY_TITLE).toBe('How cdiskutil keeps you safe');
    const list = within(gate()).getByRole('list', { name: 'How cdiskutil keeps you safe' });
    const items = within(list).getAllByRole('listitem');
    expect(items.map((item) => item.textContent)).toEqual([
      'Nothing is deleted until you review each item and confirm.',
      'Uncommitted or unpushed work needs an explicit override.',
      'Database-looking Docker volumes need a typed confirmation.',
      'Claude can suggest a cleanup plan but can never delete anything.',
    ]);
    expect([...DISCLAIMER_SAFETY_POINTS]).toEqual(items.map((item) => item.textContent));
    for (const item of items) {
      expect(item.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
    }
  });

  it('puts the acknowledgement in a row that a click anywhere on ticks, and marks it ticked', async () => {
    const user = userEvent.setup();
    renderApp();
    await screen.findByRole('alertdialog');

    const row = checkbox().closest('label');
    expect(row).not.toBeNull();
    const ticked = styles.ackChecked ?? 'missing';
    expect(row?.className).not.toContain(ticked);

    // On the words, not on the box.
    await user.click(screen.getByText(DISCLAIMER_CHECK_LABEL));
    expect(checkbox()).toBeChecked();
    expect(row?.className).toContain(ticked);
    expect(continueButton()).toBeEnabled();

    // On the row itself.
    await user.click(row as HTMLElement);
    expect(checkbox()).not.toBeChecked();
    expect(row?.className).not.toContain(ticked);
    expect(continueButton()).toBeDisabled();
  });

  it('puts Quit on the left and the primary button, "I understand, continue", on the right', async () => {
    renderApp();
    await screen.findByRole('alertdialog');

    expect(DISCLAIMER_CONTINUE_LABEL).toBe('I understand, continue');
    expect(quitButton().compareDocumentPosition(continueButton())).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
    // Side by side in one footer row (no banner or contentinfo landmarks inside a dialog).
    expect(quitButton().parentElement).toBe(continueButton().parentElement);
    expect(within(gate()).queryByRole('banner')).not.toBeInTheDocument();
    expect(within(gate()).queryByRole('contentinfo')).not.toBeInTheDocument();
  });
});

describe("the gate's Quit button", () => {
  it('asks main to quit and saves nothing', async () => {
    const user = userEvent.setup();
    renderApp();
    await screen.findByRole('alertdialog');
    const systemQuit = vi.spyOn(client, 'systemQuit');
    const settingsSet = vi.spyOn(client, 'settingsSet');

    await user.click(quitButton());

    expect(systemQuit).toHaveBeenCalledTimes(1);
    expect(settingsSet).not.toHaveBeenCalled();
    expect(useSettingsStore.getState().disclaimerAccepted).toBe(false);
    // Until the process ends the gate stays: quitting is not a way past it.
    expect(gate()).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('works without ticking the box', async () => {
    const user = userEvent.setup();
    renderApp();
    await screen.findByRole('alertdialog');
    const systemQuit = vi.spyOn(client, 'systemQuit');

    expect(checkbox()).not.toBeChecked();
    await user.click(quitButton());
    expect(systemQuit).toHaveBeenCalledTimes(1);
  });

  it('tells the user when the app could not quit', async () => {
    const user = userEvent.setup();
    renderApp();
    await screen.findByRole('alertdialog');
    vi.spyOn(client, 'systemQuit').mockResolvedValue({
      ok: false,
      error: { code: 'INTERNAL', message: 'systemQuit did not complete.' },
    });

    await user.click(quitButton());

    expect(await screen.findByRole('alert')).toHaveTextContent(QUIT_FAILED_TEXT);
    expect(gate()).toBeInTheDocument();
  });
});
