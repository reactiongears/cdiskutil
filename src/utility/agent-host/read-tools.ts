// Scoped read tools for the summary session (spec 5.3): an in-process MCP server with
// read_file, grep and git_log. Every call gets the worktree root explicitly and re-checks it.
//
// - Paths: lexical containment, then realpath containment (prefix plus separator), then the
//   denylist on both the requested and the resolved relative path. Files open with O_NOFOLLOW
//   and must be regular files.
// - Denylist (case-insensitive, macOS volumes usually are): any `.git`, `.ssh`, `.aws` or `.gnupg`
//   segment; basenames `.env*`, `.npmrc`, `.netrc`, `.git-credentials`, `id_*`, `*.pem`, `*.key`
//   and a few more key stores. grep uses the same filter and never follows symlinks.
// - grep is in-process and literal only (no regex, so no ReDoS), with a length-capped pattern.
// - git_log is one fixed argv through runRead (hardened env and flags); no -p, --stat or %G.
// - Output is capped (bytes and lines) and wrapped as untrusted data.
import { constants as fsConstants } from 'node:fs';
import { open, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import {
  createSdkMcpServer,
  tool,
  type McpSdkServerConfigWithInstance,
} from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { runRead, type CommandResult, type RunReadOptions } from '@node/exec/run-command';
import { wrapUntrusted } from './prompts';

export const READ_TOOLS_SERVER_NAME = 'cdu_read';
export const READ_TOOL_NAMES = ['read_file', 'grep', 'git_log'] as const;
export type ReadToolName = (typeof READ_TOOL_NAMES)[number];

/** read_file: bytes read from disk at most, then lines and bytes returned at most. */
export const READ_SCAN_BYTES = 1024 * 1024;
export const READ_MAX_LINES = 400;
export const READ_MAX_BYTES = 48 * 1024;
/** grep caps. */
export const GREP_PATTERN_MAX = 200;
export const GREP_MAX_MATCHES = 100;
export const GREP_MAX_FILES = 5000;
export const GREP_MAX_FILE_BYTES = 512 * 1024;
export const GREP_LINE_MAX = 240;
export const GREP_MAX_BYTES = 32 * 1024;
export const GREP_TIME_BUDGET_MS = 5000;
/** git_log output cap. */
export const GIT_LOG_MAX_BYTES = 16 * 1024;
export const GIT_LOG_TIMEOUT_MS = 15_000;

/** Fixed git log format: short hash, author date, author, subject. Never a %G (signature) field. */
export const GIT_LOG_FORMAT = '%h%x09%as%x09%an%x09%s';

/**
 * The git_log argv after `git`. runRead (buildGitReadArgv) prepends --no-pager and the hardened
 * -c flags, so the spawned command is `git --no-pager -c … -C <wt> log -n 20 … --format=<fixed>`.
 */
export function gitLogArgv(worktreeReal: string): string[] {
  return [
    '-C',
    worktreeReal,
    'log',
    '-n',
    '20',
    '--no-color',
    '--no-show-signature',
    `--format=${GIT_LOG_FORMAT}`,
  ];
}

const DENIED_SEGMENTS = new Set(['.git', '.ssh', '.aws', '.gnupg']);
const DENIED_BASENAMES = new Set([
  '.npmrc',
  '.netrc',
  '_netrc',
  '.git-credentials',
  '.pgpass',
  '.pypirc',
]);
const DENIED_EXTENSIONS = ['.pem', '.key', '.p12', '.pfx'];
const BINARY_SNIFF_BYTES = 8000;

/** Thrown for any refusal; the message is safe to show the model (no absolute paths). */
export class ReadToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReadToolError';
  }
}

/** True when a path relative to the worktree root must never be read or searched. */
export function isDeniedRelPath(rel: string): boolean {
  const segments = rel.split(/[\\/]+/).filter((s) => s.length > 0 && s !== '.');
  for (const raw of segments) {
    if (DENIED_SEGMENTS.has(raw.toLowerCase())) return true;
  }
  const base = segments.at(-1)?.toLowerCase();
  if (base === undefined) return false;
  if (base.startsWith('.env')) return true;
  if (DENIED_BASENAMES.has(base)) return true;
  if (base.startsWith('id_')) return true;
  return DENIED_EXTENSIONS.some((ext) => base.endsWith(ext));
}

function isInside(root: string, p: string): boolean {
  return p === root || p.startsWith(root.endsWith(path.sep) ? root : `${root}${path.sep}`);
}

async function realRoot(root: string): Promise<string> {
  if (typeof root !== 'string' || !path.isAbsolute(root) || root.includes('\0')) {
    throw new ReadToolError('invalid worktree root');
  }
  let real: string;
  try {
    real = await realpath(root);
  } catch {
    throw new ReadToolError('worktree root is not readable');
  }
  if (real === path.parse(real).root) throw new ReadToolError('invalid worktree root');
  return real;
}

export interface ResolvedPath {
  rootReal: string;
  real: string;
  /** Path relative to the real root ('' for the root itself). */
  rel: string;
}

/**
 * Resolves `requested` (relative to the root, or absolute inside it) and enforces containment
 * and the denylist on both the lexical and the resolved path.
 */
export async function resolveInsideRoot(root: string, requested: string): Promise<ResolvedPath> {
  const rootReal = await realRoot(root);
  if (typeof requested !== 'string' || requested.length > 4096 || requested.includes('\0')) {
    throw new ReadToolError('invalid path');
  }
  const req = requested.length === 0 ? '.' : requested;
  const rootLexical = path.resolve(root);
  let lexical: string;
  let lexicalRel: string;
  if (path.isAbsolute(req)) {
    lexical = path.resolve(req);
    if (isInside(rootReal, lexical)) lexicalRel = path.relative(rootReal, lexical);
    else if (isInside(rootLexical, lexical)) lexicalRel = path.relative(rootLexical, lexical);
    else throw new ReadToolError('path is outside the worktree');
  } else {
    lexical = path.resolve(rootReal, req);
    if (!isInside(rootReal, lexical)) throw new ReadToolError('path is outside the worktree');
    lexicalRel = path.relative(rootReal, lexical);
  }
  if (isDeniedRelPath(lexicalRel)) throw new ReadToolError('path is not readable by policy');
  let real: string;
  try {
    real = await realpath(lexical);
  } catch {
    throw new ReadToolError('path not found');
  }
  if (!isInside(rootReal, real)) throw new ReadToolError('path resolves outside the worktree');
  const rel = path.relative(rootReal, real);
  if (isDeniedRelPath(rel)) throw new ReadToolError('path is not readable by policy');
  return { rootReal, real, rel };
}

/** Reads at most `maxBytes` from a regular file opened with O_NOFOLLOW. */
async function readCapped(
  file: string,
  maxBytes: number,
): Promise<{ data: Buffer; size: number } | null> {
  let handle;
  try {
    handle = await open(file, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  } catch {
    return null;
  }
  try {
    const st = await handle.stat();
    if (!st.isFile()) return null;
    const want = Math.min(maxBytes, st.size);
    const buf = Buffer.alloc(want);
    let off = 0;
    while (off < want) {
      const { bytesRead } = await handle.read(buf, off, want - off, off);
      if (bytesRead === 0) break;
      off += bytesRead;
    }
    return { data: buf.subarray(0, off), size: st.size };
  } finally {
    await handle.close();
  }
}

function isBinary(data: Buffer): boolean {
  return data.subarray(0, BINARY_SNIFF_BYTES).includes(0);
}

/** Cuts `text` to at most `maxBytes` UTF-8 bytes on a character boundary. */
function cutBytes(text: string, maxBytes: number): { text: string; cut: boolean } {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return { text, cut: false };
  let end = maxBytes;
  while (end > 0 && ((buf[end] ?? 0) & 0xc0) === 0x80) end -= 1;
  return { text: buf.subarray(0, end).toString('utf8'), cut: true };
}

export interface ReadFileArgs {
  path: string;
  /** 1-based first line. */
  start_line?: number;
}

/** read_file: returns the text (capped), or throws ReadToolError. */
export async function readFileScoped(root: string, args: ReadFileArgs): Promise<string> {
  const resolved = await resolveInsideRoot(root, args.path);
  const read = await readCapped(resolved.real, READ_SCAN_BYTES);
  if (read === null) throw new ReadToolError('not a readable regular file');
  if (isBinary(read.data)) return `${resolved.rel}: binary file, not shown`;
  const lines = read.data.toString('utf8').split('\n');
  const start = Math.max(1, Math.floor(args.start_line ?? 1));
  const slice = lines.slice(start - 1, start - 1 + READ_MAX_LINES);
  const { text, cut } = cutBytes(slice.join('\n'), READ_MAX_BYTES);
  const truncated =
    cut || start - 1 + READ_MAX_LINES < lines.length || read.size > read.data.length;
  const note = truncated
    ? `\n[truncated: showing from line ${start}, at most ${READ_MAX_LINES} lines / ${READ_MAX_BYTES} bytes]`
    : '';
  return wrapUntrusted(`file ${resolved.rel}`, text + note);
}

export interface GrepArgs {
  pattern: string;
  /** Directory or file relative to the root; the whole worktree when absent. */
  path?: string;
  ignore_case?: boolean;
}

export interface GrepResult {
  matches: string[];
  truncated: boolean;
}

/** grep: literal match only, in-process, symlinks never followed, denied paths skipped. */
export async function grepScoped(
  root: string,
  args: GrepArgs,
  now: () => number = Date.now,
): Promise<GrepResult> {
  if (typeof args.pattern !== 'string' || args.pattern.length === 0) {
    throw new ReadToolError('pattern is empty');
  }
  if (args.pattern.length > GREP_PATTERN_MAX || args.pattern.includes('\0')) {
    throw new ReadToolError(`pattern must be at most ${GREP_PATTERN_MAX} characters`);
  }
  const resolved = await resolveInsideRoot(root, args.path ?? '.');
  const ignoreCase = args.ignore_case === true;
  const needle = ignoreCase ? args.pattern.toLowerCase() : args.pattern;
  const deadline = now() + GREP_TIME_BUDGET_MS;
  const matches: string[] = [];
  let bytes = 0;
  let files = 0;
  let truncated = false;

  const scanFile = async (abs: string, rel: string): Promise<boolean> => {
    files += 1;
    const read = await readCapped(abs, GREP_MAX_FILE_BYTES);
    if (read === null || isBinary(read.data)) return true;
    const lines = read.data.toString('utf8').split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] ?? '';
      const hay = ignoreCase ? line.toLowerCase() : line;
      if (!hay.includes(needle)) continue;
      const shown = line.length > GREP_LINE_MAX ? `${line.slice(0, GREP_LINE_MAX)}…` : line;
      const entry = `${rel}:${i + 1}: ${shown}`;
      bytes += Buffer.byteLength(entry) + 1;
      if (matches.length >= GREP_MAX_MATCHES || bytes > GREP_MAX_BYTES) {
        truncated = true;
        return false;
      }
      matches.push(entry);
    }
    return true;
  };

  const handle = await open(resolved.real, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW).catch(
    () => null,
  );
  const st = handle ? await handle.stat() : null;
  await handle?.close();
  if (st === null) throw new ReadToolError('path not found');
  if (st.isFile()) {
    await scanFile(resolved.real, resolved.rel);
    return { matches, truncated };
  }
  if (!st.isDirectory()) throw new ReadToolError('not a file or directory');

  const stack: string[] = [resolved.real];
  while (stack.length > 0) {
    if (now() > deadline || files >= GREP_MAX_FILES) {
      truncated = true;
      break;
    }
    const dir = stack.pop() as string;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const subdirs: string[] = [];
    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      const rel = path.relative(resolved.rootReal, abs);
      if (!isInside(resolved.rootReal, abs) || isDeniedRelPath(rel)) continue;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules') continue;
        subdirs.push(abs);
      } else if (entry.isFile()) {
        if (!(await scanFile(abs, rel))) return { matches, truncated: true };
        if (now() > deadline || files >= GREP_MAX_FILES) {
          truncated = true;
          break;
        }
      }
    }
    for (let i = subdirs.length - 1; i >= 0; i--) stack.push(subdirs[i] as string);
  }
  return { matches, truncated };
}

export type GitRead = (argv: readonly string[], opts: RunReadOptions) => Promise<CommandResult>;

const defaultGitRead: GitRead = (argv, opts) => runRead('git', argv, opts);

/** git_log: the fixed argv only; returns capped stdout wrapped as untrusted data. */
export async function gitLogScoped(
  root: string,
  gitPath: string | null,
  gitRead: GitRead = defaultGitRead,
): Promise<string> {
  if (gitPath === null) throw new ReadToolError('git is not available');
  const rootReal = await realRoot(root);
  const result = await gitRead(gitLogArgv(rootReal), {
    binaryPath: gitPath,
    timeoutMs: GIT_LOG_TIMEOUT_MS,
    maxBuffer: GIT_LOG_MAX_BYTES * 4,
  });
  if (result.exitCode !== 0) throw new ReadToolError('git log failed');
  const { text, cut } = cutBytes(result.stdout, GIT_LOG_MAX_BYTES);
  return wrapUntrusted('git log', cut ? `${text}\n[truncated]` : text);
}

// ---------------------------------------------------------------------------------------
// MCP server

type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean };

function ok(text: string): ToolResult {
  return { content: [{ type: 'text', text }] };
}

function fail(err: unknown): ToolResult {
  const message = err instanceof ReadToolError ? err.message : 'tool failed';
  return { content: [{ type: 'text', text: `error: ${message}` }], isError: true };
}

export interface ReadToolsContext {
  /** Absolute worktree root; every call re-resolves it. */
  root: string;
  gitPath: string | null;
  gitRead?: GitRead;
}

/** Per-call MCP tool timeout (the SDK's per-server wall clock). */
export const READ_TOOLS_TIMEOUT_MS = 30_000;

/** The in-process MCP server for one summary session. */
export function createReadToolsServer(ctx: ReadToolsContext): McpSdkServerConfigWithInstance {
  const { root, gitPath } = ctx;
  const gitRead = ctx.gitRead ?? defaultGitRead;
  const server = createSdkMcpServer({
    name: READ_TOOLS_SERVER_NAME,
    version: '1.0.0',
    // Never deferred behind ToolSearch, which is a blocked built-in.
    alwaysLoad: true,
    tools: [
      tool(
        'read_file',
        `Read a text file in the worktree. Path is relative to the worktree root. Returns at most ${READ_MAX_LINES} lines.`,
        {
          path: z.string().min(1).max(4096),
          start_line: z.number().int().min(1).max(1_000_000).optional(),
        },
        async (args) => {
          try {
            return ok(await readFileScoped(root, args));
          } catch (err) {
            return fail(err);
          }
        },
        { annotations: { readOnlyHint: true, openWorldHint: false } },
      ),
      tool(
        'grep',
        `Search worktree files for a literal string (not a regex). Returns at most ${GREP_MAX_MATCHES} matching lines.`,
        {
          pattern: z.string().min(1).max(GREP_PATTERN_MAX),
          path: z.string().max(4096).optional(),
          ignore_case: z.boolean().optional(),
        },
        async (args) => {
          try {
            const { matches, truncated } = await grepScoped(root, args);
            const body = matches.length === 0 ? 'no matches' : matches.join('\n');
            return ok(wrapUntrusted('grep', truncated ? `${body}\n[truncated]` : body));
          } catch (err) {
            return fail(err);
          }
        },
        { annotations: { readOnlyHint: true, openWorldHint: false } },
      ),
      tool(
        'git_log',
        'Show the last 20 commits of the worktree (hash, date, author, subject).',
        {},
        async () => {
          try {
            return ok(await gitLogScoped(root, gitPath, gitRead));
          } catch (err) {
            return fail(err);
          }
        },
        { annotations: { readOnlyHint: true, openWorldHint: false } },
      ),
    ],
  });
  return { ...server, timeout: READ_TOOLS_TIMEOUT_MS };
}
