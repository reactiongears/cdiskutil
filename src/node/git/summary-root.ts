// Can a worktree item be used as the file root of a summary session?
//
// The item comes from `git worktree list` in a repository the user did not necessarily write, so
// its path is attacker-influenced: a crafted .git can list a "worktree" at e.g. ~/.aws. Main
// (before it asks for a summary) and the agent host (before it starts a session) both refuse:
//   - items git flags as missing or prunable (the path is not a live checkout),
//   - a path that is not absolute or not a directory,
//   - a root without its own `.git` entry: a regular file for a linked worktree, a directory (or
//     a `gitdir:` file, as with --separate-git-dir) for the primary one. Never a symlink.
// The read tools add their own checks on every call (read-tools.ts); this is the first gate.
import { lstat, stat } from 'node:fs/promises';
import path from 'node:path';
import type { WorktreeItem } from '@shared/contracts';

export type SummaryRootCheck = { ok: true } | { ok: false; reason: string };

export async function checkSummaryRoot(
  item: Pick<WorktreeItem, 'path' | 'flags'>,
): Promise<SummaryRootCheck> {
  if (item.flags.missing) return { ok: false, reason: 'worktree folder is missing' };
  if (item.flags.prunable) return { ok: false, reason: 'worktree is prunable' };
  const root = item.path;
  if (typeof root !== 'string' || !path.isAbsolute(root) || root.includes('\0')) {
    return { ok: false, reason: 'worktree path is not absolute' };
  }
  try {
    if (!(await stat(root)).isDirectory()) {
      return { ok: false, reason: 'worktree path is not a directory' };
    }
  } catch {
    return { ok: false, reason: 'worktree folder is missing' };
  }
  let dotGit;
  try {
    dotGit = await lstat(path.join(root, '.git'));
  } catch {
    return { ok: false, reason: 'worktree has no .git entry' };
  }
  const ok = item.flags.primary ? dotGit.isDirectory() || dotGit.isFile() : dotGit.isFile();
  return ok ? { ok: true } : { ok: false, reason: 'worktree .git entry is not a git checkout' };
}
