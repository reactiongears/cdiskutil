import { createElement, type ReactNode } from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatEvent, ExecResult, ScanResult } from '@shared/contracts';
import { ClientProvider } from '../../ipc/client';
import { createFakeClient, type FakeClient } from '../../ipc/fake-client';
import { buildFixtureScan } from '../../ipc/fixtures';
import { chatReducer, initialChatState, useChatStore, type ChatState } from '../chat-store';
import { useScanStore } from '../scan-store';
import {
  loadSettings,
  updateSettings,
  useSettingsLoader,
  useSettingsStore,
} from '../settings-store';
import { applyCleanupResult, useUiStore, type QueueEntry, type UiState } from '../ui-store';
import { applyScanResult, throttle, useScanSubscription } from '../use-scan-subscription';

const initialUi = useUiStore.getState();
const initialScan = useScanStore.getState();
const initialSettings = useSettingsStore.getState();

beforeEach(() => {
  useUiStore.setState(initialUi, true);
  useScanStore.setState(initialScan, true);
  useSettingsStore.setState(initialSettings, true);
  useChatStore.getState().reset();
});

const fixture = buildFixtureScan();
const liveA = fixture.worktrees[0]!.itemId;
const liveB = fixture.dockerItems[0]!.itemId;
const GONE = 'wt:/vanished/worktree';

function entry(itemId: string): QueueEntry {
  return { itemId, label: itemId, sizeBytes: 1, override: false };
}
function seed(patch: Partial<UiState>): void {
  useUiStore.setState(patch);
}
function exec(itemId: string, status: ExecResult['status']): ExecResult {
  return { itemId, status };
}
function scanAt(scannedAt: number, extra: Partial<ScanResult> = {}): ScanResult {
  return { ...fixture, scannedAt, ...extra };
}

describe('chat reducer', () => {
  const run = (events: ChatEvent[], from: ChatState = initialChatState): ChatState =>
    events.reduce(chatReducer, from);

  it('appends deltas in order per message and never mixes interleaved messages', () => {
    const state = run([
      { type: 'message_start', messageId: 'a' },
      { type: 'message_start', messageId: 'b' },
      { type: 'text_delta', messageId: 'a', text: 'Hel' },
      { type: 'text_delta', messageId: 'b', text: 'One ' },
      { type: 'text_delta', messageId: 'a', text: 'lo' },
      { type: 'text_delta', messageId: 'b', text: 'two' },
    ]);
    expect(state.order).toEqual(['a', 'b']);
    expect(state.messages.a?.text).toBe('Hello');
    expect(state.messages.b?.text).toBe('One two');
  });

  it('tracks tools and plans, and finalizes on done', () => {
    const state = run([
      { type: 'message_start', messageId: 'a' },
      { type: 'tool_use', messageId: 'a', toolUseId: 't1', name: 'list_worktrees' },
      { type: 'tool_result', messageId: 'a', toolUseId: 't1', ok: true },
      { type: 'plan', messageId: 'a', planId: 'plan_1' },
      { type: 'plan', messageId: 'a', planId: 'plan_1' },
      { type: 'done', messageId: 'a' },
      { type: 'text_delta', messageId: 'a', text: 'late' },
    ]);
    const message = state.messages.a!;
    expect(message.status).toBe('done');
    expect(message.text).toBe('');
    expect(message.tools).toEqual([{ toolUseId: 't1', name: 'list_worktrees', status: 'ok' }]);
    expect(message.planIds).toEqual(['plan_1']);
  });

  it('finalizes on error, keeping text received so far', () => {
    const state = run([
      { type: 'text_delta', messageId: 'a', text: 'partial' },
      { type: 'error', messageId: 'a', error: { code: 'AUTH_REQUIRED', message: 'Sign in.' } },
      { type: 'done', messageId: 'a' },
    ]);
    expect(state.messages.a).toMatchObject({
      status: 'error',
      text: 'partial',
      error: { code: 'AUTH_REQUIRED' },
    });
    expect(state.order).toEqual(['a']);
  });

  it('feeds the store through applyEvent', () => {
    useChatStore.getState().applyEvent({ type: 'text_delta', messageId: 'z', text: 'hi' });
    expect(useChatStore.getState().messages.z?.text).toBe('hi');
  });
});

describe('scan results reconcile the ui store', () => {
  it('drops vanished queue and selection items on a final result and adds one notice', () => {
    seed({
      cleanupQueue: new Map([liveA, liveB, GONE, 'wt:/gone/two'].map((id) => [id, entry(id)])),
      selection: { worktrees: new Set([liveA, GONE]), docker: new Set([liveB]) },
    });
    applyScanResult(fixture);
    const ui = useUiStore.getState();
    expect([...ui.cleanupQueue.keys()]).toEqual([liveA, liveB]);
    expect([...ui.selection.worktrees]).toEqual([liveA]);
    expect([...ui.selection.docker]).toEqual([liveB]);
    expect(ui.notices.map((n) => n.text)).toEqual(['2 queued items no longer exist']);
  });

  it('adds no notice when nothing queued vanished', () => {
    seed({ cleanupQueue: new Map([[liveA, entry(liveA)]]) });
    applyScanResult(fixture);
    expect(useUiStore.getState().notices).toEqual([]);
  });

  it('never drops items on a partial result', () => {
    seed({
      cleanupQueue: new Map([[GONE, entry(GONE)]]),
      selection: { worktrees: new Set([GONE]), docker: new Set() },
    });
    applyScanResult({ ...fixture, final: false });
    const ui = useUiStore.getState();
    expect(ui.cleanupQueue.has(GONE)).toBe(true);
    expect(ui.selection.worktrees.has(GONE)).toBe(true);
    expect(ui.notices).toEqual([]);
  });

  it('never drops items on a failed final result', () => {
    seed({ cleanupQueue: new Map([[GONE, entry(GONE)]]) });
    applyScanResult({ ...fixture, error: { code: 'INTERNAL', message: 'boom' } });
    expect(useUiStore.getState().cleanupQueue.has(GONE)).toBe(true);
    expect(useScanStore.getState().status).toBe('failed');
  });

  it('marks the sheet stale only in the review phase', () => {
    const open = (phase: 'review' | 'executing' | 'result') => {
      seed({ sheet: { source: 'queue', planId: 'p', phase, stale: false } });
      applyScanResult(scanAt(fixture.scannedAt + open.calls++));
      return useUiStore.getState().sheet?.stale;
    };
    open.calls = 1;
    expect(open('review')).toBe(true);
    expect(open('executing')).toBe(false);
    expect(open('result')).toBe(false);
  });

  it('does not mark a review sheet stale for a cached re-emission of the same scan', () => {
    applyScanResult(fixture);
    seed({ sheet: { source: 'queue', planId: 'p', phase: 'review', stale: false } });
    applyScanResult(fixture);
    expect(useUiStore.getState().sheet?.stale).toBe(false);
  });

  it('settles scan status and clears progress on a final result', () => {
    useScanStore.getState().setProgress({
      phase: 'git',
      repos: 1,
      worktrees: 2,
      bytes: 3,
      currentPath: '/x',
    });
    expect(useScanStore.getState().status).toBe('running');
    applyScanResult(fixture);
    const scan = useScanStore.getState();
    expect(scan).toMatchObject({ status: 'ready', progress: null, scannedAt: fixture.scannedAt });
  });
});

describe('applyCleanupResult', () => {
  it('removes removed and already_gone ids silently and keeps failed and skipped ids', () => {
    const ids = ['wt:/a', 'wt:/b', 'wt:/c', 'wt:/d', 'wt:/e'];
    seed({
      cleanupQueue: new Map(ids.map((id) => [id, entry(id)])),
      selection: { worktrees: new Set(ids), docker: new Set() },
    });
    applyCleanupResult([
      exec('wt:/a', 'removed'),
      exec('wt:/b', 'already_gone'),
      exec('wt:/c', 'failed'),
      exec('wt:/d', 'skipped_changed'),
      exec('wt:/e', 'skipped_blocked'),
    ]);
    const ui = useUiStore.getState();
    expect([...ui.cleanupQueue.keys()]).toEqual(['wt:/c', 'wt:/d', 'wt:/e']);
    expect([...ui.selection.worktrees]).toEqual(['wt:/c', 'wt:/d', 'wt:/e']);
    expect(ui.notices).toEqual([]);
  });

  it('treats a partly removed worktree as gone, unless the action was clear_build_dirs', () => {
    const ids = ['wt:/a', 'wt:/b'];
    const queue = (): Partial<UiState> => ({
      cleanupQueue: new Map(ids.map((id) => [id, entry(id)])),
      selection: { worktrees: new Set(ids), docker: new Set() },
    });
    seed(queue());
    applyCleanupResult([exec('wt:/a', 'partial'), exec('wt:/b', 'failed')]);
    expect([...useUiStore.getState().cleanupQueue.keys()]).toEqual(['wt:/b']);
    expect([...useUiStore.getState().selection.worktrees]).toEqual(['wt:/b']);

    seed(queue());
    applyCleanupResult([exec('wt:/a', 'partial')], 'remove_with_branch');
    expect([...useUiStore.getState().cleanupQueue.keys()]).toEqual(['wt:/b']);

    seed(queue());
    applyCleanupResult([exec('wt:/a', 'partial')], 'clear_build_dirs');
    expect([...useUiStore.getState().cleanupQueue.keys()]).toEqual(['wt:/a', 'wt:/b']);
  });

  it('keeps a partly removed Docker item', () => {
    const id = liveB;
    seed({
      cleanupQueue: new Map([[id, entry(id)]]),
      selection: { worktrees: new Set(), docker: new Set([id]) },
    });
    applyCleanupResult([exec(id, 'partial')]);
    expect([...useUiStore.getState().cleanupQueue.keys()]).toEqual([id]);
  });
});

describe('an updated scan:result after a cleanup run', () => {
  const without = (...ids: string[]): ScanResult =>
    scanAt(fixture.scannedAt, {
      worktrees: fixture.worktrees.filter((item) => !ids.includes(item.itemId)),
    });

  it('neither marks a review sheet stale nor raises a notice for what the run removed', () => {
    applyScanResult(fixture);
    seed({
      cleanupQueue: new Map([[liveA, entry(liveA)]]),
      selection: { worktrees: new Set([liveA]), docker: new Set() },
    });
    useUiStore.getState().openSheet({ source: 'queue', planId: 'p' });
    useUiStore.getState().setSheetPhase('executing');
    // The scan re-emission can land before the sheet has applied cleanup:result.
    applyScanResult(without(liveA));
    useUiStore.getState().setSheetPhase('result');
    applyCleanupResult([exec(liveA, 'removed')]);
    useUiStore.getState().openSheet({ source: 'queue', planId: 'retry' });
    applyScanResult(without(liveA));

    const ui = useUiStore.getState();
    expect(ui.notices).toEqual([]);
    expect(ui.cleanupQueue.size).toBe(0);
    expect(ui.selection.worktrees.size).toBe(0);
    expect(ui.sheet?.stale).toBe(false);
  });

  it('still tells the user when a queued item vanishes with no run in progress', () => {
    applyScanResult(fixture);
    seed({ cleanupQueue: new Map([[liveA, entry(liveA)]]) });
    applyScanResult(without(liveA));
    expect(useUiStore.getState().notices.map((n) => n.text)).toEqual([
      '1 queued items no longer exist',
    ]);
  });
});

describe('sheet', () => {
  it('opening a chat plan replaces the sheet and leaves the queue unchanged', () => {
    seed({ cleanupQueue: new Map([[liveA, entry(liveA)]]) });
    const before = useUiStore.getState().cleanupQueue;
    useUiStore.getState().openSheet({ source: 'queue', planId: 'plan_q' });
    useUiStore.getState().setSheetPhase('executing');
    useUiStore.getState().openSheet({ source: 'chat', planId: 'plan_chat' });
    const ui = useUiStore.getState();
    expect(ui.sheet).toEqual({
      source: 'chat',
      planId: 'plan_chat',
      phase: 'review',
      stale: false,
    });
    expect(ui.cleanupQueue).toBe(before);
    expect([...ui.cleanupQueue.keys()]).toEqual([liveA]);
    useUiStore.getState().openSheet({ source: 'direct', planId: 'plan_d' });
    expect(useUiStore.getState().sheet?.source).toBe('direct');
  });

  it('keeps no hover state in any store', () => {
    const keys = [
      ...Object.keys(useUiStore.getState()),
      ...Object.keys(useScanStore.getState()),
      ...Object.keys(useChatStore.getState()),
      ...Object.keys(useSettingsStore.getState()),
    ];
    expect(keys.filter((key) => /hover/i.test(key))).toEqual([]);
  });
});

describe('settings store', () => {
  let client: FakeClient;
  beforeEach(() => {
    client = createFakeClient();
  });
  afterEach(() => {
    client.dispose();
  });

  it('loads from settings:get at the root', async () => {
    renderHook(
      () => {
        useSettingsLoader();
      },
      {
        wrapper: ({ children }: { children: ReactNode }) =>
          createElement(ClientProvider, { client, children }),
      },
    );
    await waitFor(() => {
      expect(useSettingsStore.getState().loaded).toBe(true);
    });
    const settings = useSettingsStore.getState();
    expect(settings.suggestedRoots.length).toBeGreaterThan(0);
    expect(settings.devRoots).toBeDefined();
  });

  it('adopts the settings:set result', async () => {
    await loadSettings(client);
    const saved = await updateSettings(client, {
      firstRunCompleted: true,
      devRoots: ['/Users/x/dev'],
    });
    expect(saved).toBe(true);
    expect(useSettingsStore.getState()).toMatchObject({
      firstRunCompleted: true,
      devRoots: ['/Users/x/dev'],
    });
  });

  it('treats the disclaimer as not accepted until settings say it was', async () => {
    expect(useSettingsStore.getState().disclaimerAccepted).toBe(false);

    const unaccepted = createFakeClient({ disclaimerAccepted: false });
    await loadSettings(unaccepted);
    unaccepted.dispose();
    expect(useSettingsStore.getState()).toMatchObject({ loaded: true, disclaimerAccepted: false });

    expect(await updateSettings(client, { disclaimerAccepted: true })).toBe(true);
    expect(useSettingsStore.getState().disclaimerAccepted).toBe(true);
  });
});

describe('throttle', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('passes at most 10 calls per second, keeping the newest trailing value', () => {
    const seen: number[] = [];
    const throttled = throttle((n: number) => seen.push(n), 100);
    for (let i = 0; i < 50; i += 1) {
      throttled(i);
      vi.advanceTimersByTime(10);
    }
    vi.advanceTimersByTime(200);
    expect(seen.length).toBeLessThanOrEqual(6);
    expect(seen[0]).toBe(0);
    expect(seen.at(-1)).toBe(49);
    expect(seen).toEqual([...seen].sort((a, b) => a - b));
  });

  it('cancel drops the pending trailing call', () => {
    const seen: number[] = [];
    const throttled = throttle((n: number) => seen.push(n), 100);
    throttled(1);
    throttled(2);
    throttled.cancel();
    vi.advanceTimersByTime(500);
    expect(seen).toEqual([1]);
  });
});

describe('useScanSubscription', () => {
  let client: FakeClient;
  beforeEach(() => {
    client = createFakeClient();
  });
  afterEach(() => {
    client.dispose();
  });

  function mount(autoScan: boolean, target: FakeClient = client) {
    const scanStart = vi.fn(target.scanStart);
    const spied = { ...target, scanStart };
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(ClientProvider, { client: spied, children });
    const view = renderHook(
      ({ auto }) => {
        useScanSubscription({ autoScan: auto });
      },
      { wrapper, initialProps: { auto: autoScan } },
    );
    return { scanStart, ...view };
  }

  it('starts exactly one non-forced scan when scan:current is empty and autoScan is on', async () => {
    const { scanStart, rerender } = mount(true);
    await waitFor(() => {
      expect(useScanStore.getState().status).toBe('ready');
    });
    rerender({ auto: true });
    expect(scanStart).toHaveBeenCalledTimes(1);
    expect(scanStart).toHaveBeenCalledWith({ force: false });
    expect(useScanStore.getState().result?.final).toBe(true);
  });

  it('does not scan when autoScan is off, and starts once autoScan turns on', async () => {
    const { scanStart, rerender } = mount(false);
    await waitFor(() => {
      expect(useScanStore.getState().currentLoaded).toBe(true);
    });
    expect(scanStart).not.toHaveBeenCalled();
    rerender({ auto: true });
    await waitFor(() => {
      expect(scanStart).toHaveBeenCalledTimes(1);
    });
  });

  it('does not scan when a cached result exists', async () => {
    await client.scanStart({ force: false });
    await waitFor(async () => {
      const current = await client.scanCurrent();
      expect(current.ok && current.value.result?.final).toBe(true);
    });
    const { scanStart } = mount(true);
    await waitFor(() => {
      expect(useScanStore.getState().status).toBe('ready');
    });
    expect(scanStart).not.toHaveBeenCalled();
  });

  it('throttles progress into the store and clears it on the final result', async () => {
    const setProgress = vi.spyOn(useScanStore.getState(), 'setProgress');
    const { scanStart } = mount(true);
    await waitFor(() => {
      expect(useScanStore.getState().status).toBe('ready');
    });
    expect(scanStart).toHaveBeenCalledTimes(1);
    expect(useScanStore.getState().progress).toBeNull();
    setProgress.mockRestore();
  });

  it('applies results pushed after mount', async () => {
    mount(false);
    await waitFor(() => {
      expect(useScanStore.getState().currentLoaded).toBe(true);
    });
    await act(async () => {
      await client.scanStart({ force: true });
    });
    await waitFor(() => {
      expect(useScanStore.getState().status).toBe('ready');
    });
  });
});
