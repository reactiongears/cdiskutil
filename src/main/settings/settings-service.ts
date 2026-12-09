// Settings live in the cache database (settings table, key "settings") behind CacheStore.
//
// settings:set strict-parses the patch and requires every root (dev roots and added paths) to be an
// existing absolute directory; what is stored is its realpath, so the scanner and the ItemIds
// built from scanned paths agree. settings:get adds `suggestedRoots`: repo roots found through
// Claude Code session logs, and ~/Documents/_dev when it exists.
import { promises as fsp } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import {
  DEFAULT_SETTINGS,
  SettingsPatchSchema,
  SettingsSchema,
  type Settings,
  type SettingsView,
} from '@shared/contracts';
import { readClaudeProjectCwds } from '@node/git/claude-projects';
import type { CacheStore } from '../cache/cache-store';
import { IpcError } from '../ipc/gateway';

export const SETTINGS_KEY = 'settings';
export const MAX_SUGGESTED_ROOTS = 200;

export interface SettingsServiceOptions {
  cache: CacheStore;
  /** Home directory; defaults to the real one. Injectable for tests. */
  home?: string;
  /** Working directories found in Claude Code session logs. */
  readClaudeCwds?: (home: string) => Promise<readonly string[]>;
}

export interface SettingsService {
  get(): Settings;
  /** Validates and stores a patch; throws IpcError VALIDATION_FAILED for a bad patch or root. */
  set(patch: unknown): Promise<Settings>;
  getView(): Promise<SettingsView>;
}

async function isDirectory(p: string): Promise<boolean> {
  try {
    return (await fsp.stat(p)).isDirectory();
  } catch {
    return false;
  }
}

/** The directory's realpath, or null when the path is relative, missing or not a directory. */
async function resolveRoot(raw: string): Promise<string | null> {
  if (raw.includes('\0') || !path.isAbsolute(raw)) return null;
  try {
    const real = await fsp.realpath(raw);
    return (await isDirectory(real)) ? real : null;
  } catch {
    return null;
  }
}

async function resolveAll(label: string, values: readonly string[]): Promise<string[]> {
  const out = new Set<string>();
  for (const value of values) {
    const real = await resolveRoot(value);
    if (real === null) {
      throw new IpcError('VALIDATION_FAILED', `${label} must be existing absolute directories`);
    }
    out.add(real);
  }
  return [...out];
}

/** Nearest ancestor (or the directory itself) that holds a `.git` entry, stopping at `home`. */
async function findRepoRoot(start: string, home: string): Promise<string | null> {
  let dir = start;
  for (let depth = 0; depth < 64; depth += 1) {
    if (dir === home || dir === path.dirname(dir)) return null;
    try {
      await fsp.stat(path.join(dir, '.git'));
      return dir;
    } catch {
      // No .git here: keep walking up.
    }
    dir = path.dirname(dir);
  }
  return null;
}

export function createSettingsService(options: SettingsServiceOptions): SettingsService {
  const { cache } = options;
  const home = options.home ?? homedir();
  const readCwds =
    options.readClaudeCwds ??
    (async (h: string) => (await readClaudeProjectCwds({ home: h })).cwds);

  function get(): Settings {
    const raw = cache.getSetting(SETTINGS_KEY);
    if (raw === undefined) return { ...DEFAULT_SETTINGS };
    try {
      const parsed = SettingsSchema.safeParse({
        ...DEFAULT_SETTINGS,
        ...(JSON.parse(raw) as object),
      });
      return parsed.success ? parsed.data : { ...DEFAULT_SETTINGS };
    } catch {
      return { ...DEFAULT_SETTINGS };
    }
  }

  async function set(patchInput: unknown): Promise<Settings> {
    const parsed = SettingsPatchSchema.safeParse(patchInput);
    if (!parsed.success) throw new IpcError('VALIDATION_FAILED', 'Invalid settings');
    const patch = parsed.data;
    const next: Settings = { ...get(), ...patch };
    if (patch.devRoots !== undefined) next.devRoots = await resolveAll('Dev roots', patch.devRoots);
    if (patch.addedPaths !== undefined) {
      next.addedPaths = await resolveAll('Added paths', patch.addedPaths);
    }
    const final = SettingsSchema.safeParse(next);
    if (!final.success) throw new IpcError('VALIDATION_FAILED', 'Invalid settings');
    cache.setSetting(SETTINGS_KEY, JSON.stringify(final.data));
    return final.data;
  }

  async function suggestedRoots(): Promise<string[]> {
    const roots = new Set<string>();
    const dev = path.join(home, 'Documents', '_dev');
    if (await isDirectory(dev)) roots.add(dev);

    let cwds: readonly string[] = [];
    try {
      cwds = await readCwds(home);
    } catch {
      // Claude Code logs are a convenience; settings still work without them.
    }
    const repoRoots = new Set<string>();
    for (const cwd of cwds) {
      if (repoRoots.size >= MAX_SUGGESTED_ROOTS) break;
      if (!path.isAbsolute(cwd) || !(await isDirectory(cwd))) continue;
      const root = await findRepoRoot(cwd, home);
      if (root !== null) repoRoots.add(root);
    }
    for (const root of [...repoRoots].sort()) {
      if (roots.size >= MAX_SUGGESTED_ROOTS) break;
      roots.add(root);
    }
    return [...roots];
  }

  return {
    get,
    set,
    async getView() {
      return { ...get(), suggestedRoots: await suggestedRoots() };
    },
  };
}
