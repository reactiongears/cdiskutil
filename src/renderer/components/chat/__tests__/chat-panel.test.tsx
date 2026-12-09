import type { ReactNode } from 'react';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatEvent, CleanupPlan } from '@shared/contracts';
import { ClientProvider, type CduClient } from '../../../ipc/client';
import { createFakeClient, type FakeClient } from '../../../ipc/fake-client';
import type { FakeClientOptions } from '../../../ipc/scenarios';
import { initialChatState, useChatStore } from '../../../state/chat-store';
import { useScanStore } from '../../../state/scan-store';
import { useUiStore } from '../../../state/ui-store';
import { ChatPanel } from '../chat-panel';
import { linkHost, SafeMarkdown } from '../safe-markdown';

const initialUi = useUiStore.getState();
const initialScan = useScanStore.getState();

const OUTDATED = 'Plan is out of date — ask again';
const SAFE_QUESTION = 'What can I delete safely?';

let fake: FakeClient | null = null;

beforeEach(() => {
  useUiStore.setState(initialUi, true);
  useScanStore.setState(initialScan, true);
  useChatStore.setState(initialChatState);
});

afterEach(() => {
  fake?.dispose();
  fake = null;
});

function makeClient(
  options: FakeClientOptions = {},
  overrides: Partial<CduClient> = {},
): CduClient {
  fake = createFakeClient(options);
  return { ...fake, ...overrides };
}

function renderWith(client: CduClient, ui: ReactNode): ReturnType<typeof render> {
  return render(<ClientProvider client={client}>{ui}</ClientProvider>);
}

function liveRegion(container: HTMLElement): HTMLElement {
  const region = container.querySelector<HTMLElement>('[aria-live="polite"]');
  if (!region) throw new Error('no polite live region');
  return region;
}

describe('SafeMarkdown', () => {
  it('renders raw HTML as text and renders no images', () => {
    const client = makeClient();
    const { container } = renderWith(
      client,
      <SafeMarkdown
        text={
          'Hi <b>bold</b> <script>alert(1)</script>\n\n<img src="x" onerror="alert(1)">\n\n![pic](https://github.com/a.png) **ok**'
        }
      />,
    );
    expect(container).toHaveTextContent('<b>bold</b>');
    expect(container).toHaveTextContent('<script>alert(1)</script>');
    expect(container.querySelector('script, b, img')).toBeNull();
    expect(container.querySelector('strong')).toHaveTextContent('ok');
  });

  it('renders links as buttons that open externally only on click', async () => {
    const user = userEvent.setup();
    const shellOpenExternal = vi.fn(() =>
      Promise.resolve({ ok: true as const, value: { opened: true } }),
    );
    const client = makeClient({}, { shellOpenExternal });
    const { container } = renderWith(
      client,
      <SafeMarkdown text="See [the docs](https://docs.docker.com/engine/) now." />,
    );
    expect(container.querySelector('a')).toBeNull();
    const link = screen.getByRole('button', { name: 'the docs (docs.docker.com)' });
    expect(link).toHaveTextContent('the docs (docs.docker.com)');
    expect(shellOpenExternal).not.toHaveBeenCalled();
    await user.click(link);
    expect(shellOpenExternal).toHaveBeenCalledExactlyOnceWith({
      url: 'https://docs.docker.com/engine/',
    });
  });
});

describe('SafeMarkdown link destinations', () => {
  it('shows the real host when the link text names a different site', () => {
    const client = makeClient({});
    renderWith(
      client,
      <SafeMarkdown text="Open [https://github.com/acme/repo](https://evil.example/steal) now." />,
    );
    const link = screen.getByRole('button', {
      name: 'https://github.com/acme/repo (evil.example)',
    });
    expect(link).toHaveTextContent('https://github.com/acme/repo (evil.example)');
    expect(link).toHaveAttribute('title', 'https://evil.example/steal');
  });

  it('shows an internationalized host in punycode, and names text-less links by host', () => {
    const client = makeClient({});
    // U+0456 (Cyrillic i) in place of the Latin i.
    const lookalike = 'g\u0456thub.com';
    renderWith(
      client,
      <SafeMarkdown
        text={`[${lookalike}](https://${lookalike}/x) and [](https://docs.docker.com/)`}
      />,
    );
    expect(screen.getByRole('button', { name: /\(xn--[a-z0-9-]+\.com\)$/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'docs.docker.com' })).toBeInTheDocument();
    expect(linkHost(`https://${lookalike}/x`)).toMatch(/^xn--/);
    expect(linkHost('mailto:someone@example.com')).toBe('mailto');
    expect(linkHost('not a url')).toBe('invalid link');
  });
});

describe('ChatPanel', () => {
  it('shows suggestion chips on an empty chat and sends one through chat:send', async () => {
    const user = userEvent.setup();
    const chatSend = vi.fn((args: { text: string }) => fake!.chatSend(args));
    const client = makeClient({}, { chatSend });
    renderWith(client, <ChatPanel />);

    const chip = await screen.findByRole('button', { name: SAFE_QUESTION });
    expect(screen.getAllByRole('button', { name: /\?$/ }).length).toBeGreaterThanOrEqual(2);
    await user.click(chip);

    expect(chatSend).toHaveBeenCalledExactlyOnceWith({ text: SAFE_QUESTION });
    expect(await screen.findByText(/Looking through your worktrees/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: SAFE_QUESTION })).toBeNull();
  });

  it('renders a plan card that opens the sheet only after Review and delete', async () => {
    const user = userEvent.setup();
    const client = makeClient();
    renderWith(client, <ChatPanel />);
    await user.click(await screen.findByRole('button', { name: SAFE_QUESTION }));

    const card = await screen.findByRole('region', { name: 'Cleanup plan' });
    const review = await within(card).findByRole('button', { name: 'Review and delete' });
    await waitFor(() => {
      expect(review).toBeEnabled();
    });
    expect(within(card).getAllByRole('listitem').length).toBeGreaterThan(0);
    expect(within(card).getAllByText(/\d (KB|MB|GB)/).length).toBeGreaterThan(1);
    expect(card).toHaveTextContent('Planned by Claude. Nothing runs until you confirm.');
    expect(useUiStore.getState().sheet).toBeNull();

    const queueBefore = useUiStore.getState().cleanupQueue;
    await user.click(review);
    const sheet = useUiStore.getState().sheet;
    expect(sheet).toMatchObject({ source: 'chat', phase: 'review' });
    expect(useUiStore.getState().cleanupQueue).toBe(queueBefore);
    expect(useUiStore.getState().cleanupQueue.size).toBe(0);
  });

  it.each([
    [
      'stale',
      async (base: FakeClient, id: string) => {
        const result = await base.planGet(id);
        return result.ok ? { ok: true as const, value: { ...result.value, stale: true } } : result;
      },
    ],
    [
      'expired',
      async (base: FakeClient, id: string) => {
        const result = await base.planGet(id);
        return result.ok
          ? { ok: true as const, value: { ...result.value, expiresAt: Date.now() - 1 } }
          : result;
      },
    ],
    [
      'failing',
      () =>
        Promise.resolve({
          ok: false as const,
          error: { code: 'NOT_FOUND' as const, message: 'That plan does not exist.' },
        }),
    ],
  ])('shows the out-of-date card for a %s plan with a disabled button', async (_name, planGet) => {
    const user = userEvent.setup();
    const client = makeClient({});
    const base = fake!;
    const wrapped: CduClient = {
      ...client,
      planGet: (id: string): Promise<Awaited<ReturnType<CduClient['planGet']>>> =>
        planGet(base, id),
    };
    renderWith(wrapped, <ChatPanel />);
    await user.click(await screen.findByRole('button', { name: SAFE_QUESTION }));

    const card = await screen.findByRole('region', { name: 'Cleanup plan' });
    expect(await within(card).findByText(OUTDATED)).toBeInTheDocument();
    const review = within(card).getByRole('button', { name: 'Review and delete' });
    expect(review).toBeDisabled();
    await user.click(review);
    expect(useUiStore.getState().sheet).toBeNull();
  });

  it('flips a ready card to out of date when a rescan makes the plan stale', async () => {
    const user = userEvent.setup();
    let stale = false;
    const client = makeClient({});
    const base = fake!;
    const wrapped: CduClient = {
      ...client,
      planGet: async (id: string): Promise<Awaited<ReturnType<CduClient['planGet']>>> => {
        const result = await base.planGet(id);
        return result.ok
          ? { ok: true, value: { ...result.value, stale } satisfies CleanupPlan }
          : result;
      },
    };
    renderWith(wrapped, <ChatPanel />);
    await user.click(await screen.findByRole('button', { name: SAFE_QUESTION }));
    const review = await screen.findByRole('button', { name: 'Review and delete' });
    await waitFor(() => {
      expect(review).toBeEnabled();
    });

    stale = true;
    useScanStore.setState({ scannedAt: Date.now() + 1000 });
    expect(await screen.findByText(OUTDATED)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Review and delete' })).toBeDisabled();
  });

  it('replaces the chips with sign-in copy and disables the input when signed out', async () => {
    const client = makeClient({ auth: 'signed_out' });
    renderWith(client, <ChatPanel />);

    expect(
      await screen.findByText(/Sign in to use chat: run/, { selector: 'p' }),
    ).toHaveTextContent('Sign in to use chat: run claude in Terminal and log in.');
    expect(screen.queryByRole('button', { name: SAFE_QUESTION })).toBeNull();
    expect(screen.getByRole('textbox', { name: 'Message Claude' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
  });

  it.each([
    [
      'not installed',
      { found: false, path: null, version: null, compatible: false },
      'Install Claude Code (the claude CLI) and sign in.',
    ],
    [
      'too old',
      { version: '2.1.300', compatible: false },
      'Your Claude Code is version 2.1.300; cdiskutil needs 2.1.311 or newer. Run claude update.',
    ],
  ])('says why chat is unavailable when claude is %s', async (_name, claude, copy) => {
    const base = makeClient({ auth: 'signed_out' });
    const status = await base.toolsStatus();
    if (!status.ok) throw new Error('fake tools:status failed');
    const client: CduClient = {
      ...base,
      authStatus: () => Promise.resolve({ ok: true as const, value: { state: 'unavailable' } }),
      toolsStatus: () =>
        Promise.resolve({
          ok: true as const,
          value: { ...status.value, claude: { ...status.value.claude, ...claude } },
        }),
    };
    renderWith(client, <ChatPanel />);

    expect(
      await screen.findByText((_content, el) => el?.tagName === 'P' && el.textContent === copy),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Make sure the Claude CLI/)).toBeNull();
    expect(screen.getByRole('textbox', { name: 'Message Claude' })).toBeDisabled();
  });

  it('shows the auth-expired state when chat:send is rejected', async () => {
    const user = userEvent.setup();
    const client = makeClient({ auth: 'expired' });
    renderWith(client, <ChatPanel />);
    await user.click(await screen.findByRole('button', { name: SAFE_QUESTION }));

    expect(await screen.findByText(/Your Claude sign-in expired/)).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Message Claude' })).toBeDisabled();
  });

  it('disables Send while a reply streams and announces completion politely', async () => {
    const user = userEvent.setup();
    // The reply is driven by hand, so "while it streams" is a state the test holds, not a race.
    const listeners = new Set<(event: ChatEvent) => void>();
    const emit = (event: ChatEvent): void => {
      act(() => {
        for (const listener of listeners) listener(event);
      });
    };
    const client = makeClient(
      {},
      {
        chatSend: () => Promise.resolve({ ok: true as const, value: { messageId: 'm1' } }),
        onChatEvent: (listener) => {
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        },
      },
    );
    const { container } = renderWith(client, <ChatPanel />);

    const input = await screen.findByRole('textbox', { name: 'Message Claude' });
    await waitFor(() => {
      expect(input).toBeEnabled();
    });
    await user.type(input, 'clean up');
    const send = screen.getByRole('button', { name: 'Send' });
    expect(send).toBeEnabled();
    await user.click(send);
    emit({ type: 'message_start', messageId: 'm1' });
    emit({ type: 'text_delta', messageId: 'm1', text: 'Working on it. ' });

    await user.type(input, 'and more');
    expect(send).toBeDisabled();
    expect(liveRegion(container)).toBeEmptyDOMElement();

    emit({ type: 'done', messageId: 'm1' });
    await waitFor(() => {
      expect(liveRegion(container)).toHaveTextContent(/Claude finished replying/);
    });
    expect(send).toBeEnabled();
  });

  it('stops a streaming reply with chat:abort', async () => {
    const user = userEvent.setup();
    const chatAbort = vi.fn((args: { messageId: string }) => fake!.chatAbort(args));
    const client = makeClient({ latencyMs: 40 }, { chatAbort });
    renderWith(client, <ChatPanel />);
    await user.click(await screen.findByRole('button', { name: SAFE_QUESTION }));

    const stop = await screen.findByRole('button', { name: 'Stop' });
    await waitFor(() => {
      expect(stop).toBeEnabled();
    });
    await user.click(stop);
    expect(chatAbort).toHaveBeenCalledTimes(1);
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull();
    });
  });
});
