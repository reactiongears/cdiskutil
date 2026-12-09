// Reads working directories out of Claude Code session logs (spec 4.1, Discovery).
//
// For each ~/.claude/projects/<dir> this looks at the 3 newest *.jsonl files (stopping at
// the first that yields a cwd) and at the first 64 KB of each. The directory names are
// never decoded: only a string `cwd` inside a session line is trusted.
import type { Dirent } from 'node:fs';
import { open, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';

export const MAX_JSONL_FILES_PER_PROJECT = 3;
export const MAX_JSONL_READ_BYTES = 64 * 1024;

export interface ClaudeProjectsOptions {
  /** Home directory holding `.claude/projects`; defaults to the real home. */
  home?: string;
  signal?: AbortSignal;
}

export interface ClaudeProjectsResult {
  /** Absolute cwds, one per project directory at most, in project-name order. */
  cwds: string[];
  /** Directories or files that could not be read (EACCES / EPERM). */
  deniedPaths: string[];
}

export function isDeniedError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return code === 'EACCES' || code === 'EPERM';
}

/** First parseable line carrying a non-empty absolute string `cwd`, or null. */
export function firstCwdInText(text: string): string | null {
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line.length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue; // malformed or truncated (64 KB cut) line
    }
    if (typeof parsed !== 'object' || parsed === null) continue;
    const cwd = (parsed as { cwd?: unknown }).cwd;
    if (typeof cwd === 'string' && cwd.length > 0 && !cwd.includes('\0') && path.isAbsolute(cwd)) {
      return cwd;
    }
  }
  return null;
}

async function readHead(file: string): Promise<string> {
  const handle = await open(file, 'r');
  try {
    const buf = Buffer.alloc(MAX_JSONL_READ_BYTES);
    const { bytesRead } = await handle.read(buf, 0, MAX_JSONL_READ_BYTES, 0);
    return buf.toString('utf8', 0, bytesRead);
  } finally {
    await handle.close();
  }
}

async function newestJsonl(projectDir: string, denied: string[]): Promise<string[]> {
  let entries: Dirent[];
  try {
    entries = await readdir(projectDir, { withFileTypes: true });
  } catch (err) {
    if (isDeniedError(err)) denied.push(projectDir);
    return [];
  }
  const files: Array<{ file: string; mtimeMs: number }> = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
    const file = path.join(projectDir, entry.name);
    try {
      files.push({ file, mtimeMs: (await stat(file)).mtimeMs });
    } catch (err) {
      if (isDeniedError(err)) denied.push(file);
    }
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs || (a.file < b.file ? -1 : 1));
  return files.slice(0, MAX_JSONL_FILES_PER_PROJECT).map((f) => f.file);
}

export async function readClaudeProjectCwds(
  opts: ClaudeProjectsOptions = {},
): Promise<ClaudeProjectsResult> {
  const root = path.join(opts.home ?? homedir(), '.claude', 'projects');
  const cwds: string[] = [];
  const deniedPaths: string[] = [];

  let projects: Dirent[];
  try {
    projects = await readdir(root, { withFileTypes: true });
  } catch (err) {
    if (isDeniedError(err)) deniedPaths.push(root);
    return { cwds, deniedPaths };
  }
  projects.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  for (const project of projects) {
    if (opts.signal?.aborted) break;
    if (!project.isDirectory()) continue;
    const projectDir = path.join(root, project.name);
    for (const file of await newestJsonl(projectDir, deniedPaths)) {
      if (opts.signal?.aborted) break;
      let text: string;
      try {
        text = await readHead(file);
      } catch (err) {
        if (isDeniedError(err)) deniedPaths.push(file);
        continue;
      }
      const cwd = firstCwdInText(text);
      if (cwd !== null) {
        cwds.push(cwd);
        break;
      }
    }
  }
  return { cwds, deniedPaths };
}
