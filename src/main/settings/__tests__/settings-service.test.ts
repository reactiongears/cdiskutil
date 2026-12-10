import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS, SettingsSchema } from '@shared/contracts';
import { openCacheStore, type CacheStore } from '../../cache/cache-store';
import { createSettingsService, SETTINGS_KEY, type SettingsService } from '../settings-service';

let tmp: string;
let cache: CacheStore;
let service: SettingsService;
let devRoot: string;
let addedPath: string;

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cdu-settings-')));
  devRoot = path.join(tmp, 'dev');
  addedPath = path.join(tmp, 'extra');
  fs.mkdirSync(devRoot);
  fs.mkdirSync(addedPath);
  cache = openCacheStore({ userDataDir: path.join(tmp, 'userData') });
  service = createSettingsService({ cache, home: tmp, readClaudeCwds: async () => [] });
});

afterEach(() => {
  cache.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** What a build from before the delete disclaimer wrote to the settings table: no such key. */
function storeSettingsFromBeforeTheDisclaimer() {
  const stored = {
    devRoots: [devRoot],
    addedPaths: [addedPath],
    staleDays: 30,
    summaryAutoGenerate: false,
    firstRunCompleted: true,
  };
  cache.setSetting(SETTINGS_KEY, JSON.stringify(stored));
  return stored;
}

describe('settings stored before the delete disclaimer existed', () => {
  it('load with their roots and settings intact and disclaimerAccepted false', () => {
    const stored = storeSettingsFromBeforeTheDisclaimer();
    // The strict schema alone would reject this object and fall back to the defaults (wiping the
    // roots), so this test is only meaningful while that is true.
    expect(SettingsSchema.safeParse(stored).success).toBe(false);

    const loaded = service.get();

    expect(loaded.devRoots).toEqual([devRoot]);
    expect(loaded.addedPaths).toEqual([addedPath]);
    expect(loaded).toEqual({ ...stored, disclaimerAccepted: false });
    expect(loaded).not.toEqual(DEFAULT_SETTINGS);
  });

  it('reach the renderer the same way through settings:get', async () => {
    const stored = storeSettingsFromBeforeTheDisclaimer();

    const view = await service.getView();

    expect(view).toEqual({ ...stored, disclaimerAccepted: false, suggestedRoots: [] });
  });

  it('keep their roots when the acceptance is saved, and the acceptance persists', async () => {
    const stored = storeSettingsFromBeforeTheDisclaimer();

    const saved = await service.set({ disclaimerAccepted: true });

    expect(saved).toEqual({ ...stored, disclaimerAccepted: true });
    // A new service over the same database (the next launch) reads the accepted state back.
    const nextLaunch = createSettingsService({ cache, home: tmp, readClaudeCwds: async () => [] });
    expect(nextLaunch.get()).toEqual({ ...stored, disclaimerAccepted: true });
    // And what is stored now carries the key, so it no longer needs the merge.
    const raw = cache.getSetting(SETTINGS_KEY);
    expect(SettingsSchema.safeParse(JSON.parse(raw ?? 'null')).success).toBe(true);
  });
});

describe('disclaimerAccepted', () => {
  it('is false on a fresh install, where nothing is stored yet', () => {
    expect(service.get()).toEqual(DEFAULT_SETTINGS);
    expect(service.get().disclaimerAccepted).toBe(false);
  });

  it('accepts a boolean patch and refuses anything else', async () => {
    await expect(service.set({ disclaimerAccepted: 'yes' })).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
    });
    expect(service.get().disclaimerAccepted).toBe(false);
    await expect(service.set({ disclaimerAccepted: true })).resolves.toMatchObject({
      disclaimerAccepted: true,
    });
  });
});

describe('disclaimer acceptance is tied to the install', () => {
  const onInstall = (installId: string) =>
    createSettingsService({ cache, home: tmp, readClaudeCwds: async () => [], installId });

  it('stays accepted on the same install', async () => {
    await onInstall('0.1.0:1:100').set({ disclaimerAccepted: true });
    expect(onInstall('0.1.0:1:100').get().disclaimerAccepted).toBe(true);
  });

  it('asks again after a reinstall and keeps every other setting', async () => {
    const first = onInstall('0.1.0:1:100');
    await first.set({ devRoots: [devRoot], firstRunCompleted: true, disclaimerAccepted: true });

    const reinstalled = onInstall('0.1.0:1:200');
    expect(reinstalled.get()).toMatchObject({
      devRoots: [devRoot],
      firstRunCompleted: true,
      disclaimerAccepted: false,
    });
    await reinstalled.set({ disclaimerAccepted: true });
    expect(onInstall('0.1.0:1:200').get().disclaimerAccepted).toBe(true);
  });

  it('asks again when an acceptance was stored before installs were tracked', async () => {
    await service.set({ disclaimerAccepted: true });
    expect(onInstall('0.1.0:1:100').get().disclaimerAccepted).toBe(false);
  });
});
