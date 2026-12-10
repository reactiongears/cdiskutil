import { useEffect } from 'react';
import { create } from 'zustand';
import type { AppError, SettingsPatch, SettingsView } from '@shared/contracts';
import { DEFAULT_SETTINGS } from '@shared/contracts';
import { useClient, type CduClient } from '../ipc/client';

export interface SettingsState {
  /** True after settings:get has returned once. Gates first-run routing and launch auto-scan. */
  loaded: boolean;
  /** The user accepted the delete disclaimer. Gates the whole app, the first-run wizard included. */
  disclaimerAccepted: boolean;
  firstRunCompleted: boolean;
  summaryAutoGenerate: boolean;
  devRoots: string[];
  addedPaths: string[];
  suggestedRoots: string[];
  staleDays: number;
  lastError: AppError | null;
  /** Replaces the store contents with a settings:get / settings:set result. */
  apply: (view: SettingsView) => void;
  setError: (error: AppError) => void;
}

export const useSettingsStore = create<SettingsState>()((set) => ({
  loaded: false,
  disclaimerAccepted: DEFAULT_SETTINGS.disclaimerAccepted,
  firstRunCompleted: DEFAULT_SETTINGS.firstRunCompleted,
  summaryAutoGenerate: DEFAULT_SETTINGS.summaryAutoGenerate,
  devRoots: DEFAULT_SETTINGS.devRoots,
  addedPaths: DEFAULT_SETTINGS.addedPaths,
  suggestedRoots: [],
  staleDays: DEFAULT_SETTINGS.staleDays,
  lastError: null,
  apply: (view) => {
    set({
      loaded: true,
      disclaimerAccepted: view.disclaimerAccepted,
      firstRunCompleted: view.firstRunCompleted,
      summaryAutoGenerate: view.summaryAutoGenerate,
      devRoots: view.devRoots,
      addedPaths: view.addedPaths,
      suggestedRoots: view.suggestedRoots,
      staleDays: view.staleDays,
      lastError: null,
    });
  },
  setError: (error) => {
    set({ lastError: error });
  },
}));

export async function loadSettings(client: CduClient): Promise<void> {
  const result = await client.settingsGet();
  const { apply, setError } = useSettingsStore.getState();
  if (result.ok) apply(result.value);
  else setError(result.error);
}

/** Writes a patch through settings:set and adopts the returned view. Returns whether it saved. */
export async function updateSettings(client: CduClient, patch: SettingsPatch): Promise<boolean> {
  const result = await client.settingsSet(patch);
  const { apply, setError } = useSettingsStore.getState();
  if (result.ok) apply(result.value);
  else setError(result.error);
  return result.ok;
}

/** Mounted once at the app root: loads settings:get a single time. */
export function useSettingsLoader(): void {
  const client = useClient();
  useEffect(() => {
    void loadSettings(client);
  }, [client]);
}
