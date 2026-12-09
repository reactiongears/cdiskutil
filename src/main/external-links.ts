import type { Shell } from 'electron';
import { EXTERNAL_LINK_HOSTS } from '@shared/contracts';

// The two ways the app reaches outside itself. Their IPC handlers are registered in CDU032a.

/** macOS Settings > Privacy & Security > Full Disk Access. Nothing else is ever opened here. */
export const FULL_DISK_ACCESS_URL =
  'x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles';

/**
 * https only, no credentials, default port, and a hostname exactly equal to an allowlisted
 * host (no suffix match, so github.com.evil.example and evil-github.com fail). Returns the
 * normalized href to open, or null.
 */
export function normalizeExternalUrl(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:') return null;
  if (url.username !== '' || url.password !== '' || url.port !== '') return null;
  if (!(EXTERNAL_LINK_HOSTS as readonly string[]).includes(url.hostname)) return null;
  return url.href;
}

export async function openExternal(
  raw: string,
  shell: Pick<Shell, 'openExternal'>,
): Promise<boolean> {
  const href = normalizeExternalUrl(raw);
  if (href === null) return false;
  await shell.openExternal(href, { activate: true });
  return true;
}

export async function openPrivacySettings(shell: Pick<Shell, 'openExternal'>): Promise<boolean> {
  await shell.openExternal(FULL_DISK_ACCESS_URL, { activate: true });
  return true;
}
