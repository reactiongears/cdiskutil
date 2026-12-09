// ToolLocator (spec 5.4): resolves git, docker and claude without inheriting a shell PATH.
//
// Candidates, in order: /opt/homebrew/bin, /usr/local/bin, /usr/bin (git there only when
// `xcode-select -p` succeeds, so the Command Line Tools shim never pops an install
// dialog), Docker.app resources, ~/.local/bin, then a login-shell PATH probe (cwd = home,
// absolute entries only, timeout). A candidate is accepted only when its realpath is a
// regular, executable file owned by the user or root, not group- or world-writable, and
// not under a scanned root, a node_modules folder or a temp dir. claude takes the highest
// compatible version among all accepted candidates; git and docker take the first accepted
// one. Env values are never logged.
import { realpath as fsRealpath, stat as fsStat } from 'node:fs/promises';
import { homedir, tmpdir, userInfo } from 'node:os';
import path from 'node:path';
import { execFileHardened, type CommandResult, type ExecHardenedOptions } from './exec/exec-core';
import { MINIMAL_PATH } from './exec/command-policy';
import { compareVersions } from '@lib/version/compare-versions';

export { compareVersions };

export type ToolName = 'git' | 'docker' | 'claude';

export interface ToolStatus {
  found: boolean;
  path: string | null;
  version: string | null;
  compatible: boolean;
  /** claude only: the hard floor `compatible` is judged against. */
  requiredVersion?: string;
  /** claude only: the version the pinned Agent SDK was built against (non-blocking). */
  recommendedVersion?: string;
}

/** Hard floor for the claude CLI: the oldest version the agent probe was run against (docs/dependencies.md). */
export const CLAUDE_MIN_VERSION = '2.1.311';

/** The claude CLI version bundled with the pinned Agent SDK; older is allowed but flagged. */
export const RECOMMENDED_CLAUDE_VERSION = '2.1.337';

export const DOCKER_APP_BIN = '/Applications/Docker.app/Contents/Resources/bin';
const XCODE_SELECT = '/usr/bin/xcode-select';
const USR_BIN_GIT = '/usr/bin/git';
const VERSION_TIMEOUT_MS = 10_000;
const PROBE_TIMEOUT_MS = 5_000;
const PROBE_START = '__CDU_PATH_START__';
const PROBE_END = '__CDU_PATH_END__';

export interface FileStat {
  isFile(): boolean;
  uid: number;
  mode: number;
}

export interface ToolLocatorDeps {
  realpath(p: string): Promise<string>;
  stat(p: string): Promise<FileStat>;
  exec(binary: string, argv: readonly string[], opts: ExecHardenedOptions): Promise<CommandResult>;
  home: string;
  uid: number;
  /** The user's login shell (absolute), from the passwd entry. */
  shell: string;
  /** Directories whose contents are never trusted as tools (realpaths). */
  tmpDirs: string[];
}

export interface ToolLocatorOptions {
  /** Scan roots (realpaths); tools inside them are refused. */
  scannedRoots?: readonly string[];
}

function defaultDeps(): ToolLocatorDeps {
  let shell = '/bin/zsh';
  try {
    const s = userInfo().shell;
    if (s && path.isAbsolute(s)) shell = s;
  } catch {
    // keep the default
  }
  return {
    realpath: (p) => fsRealpath(p),
    stat: (p) => fsStat(p),
    exec: execFileHardened,
    home: homedir(),
    uid: process.getuid?.() ?? -1,
    shell,
    tmpDirs: ['/tmp', '/private/tmp', '/var/folders', '/private/var/folders', tmpdir()],
  };
}

export function parseVersion(output: string): string | null {
  const m = /(\d+\.\d+\.\d+)/.exec(output);
  return m?.[1] ?? null;
}

/**
 * Picks the highest compatible entry; when none is compatible, the highest version overall.
 * Entries with an unreadable version only win when no entry has a version. Ties keep order.
 */
function pickHighest(list: readonly ToolStatus[]): ToolStatus | null {
  const compatible = list.filter((s) => s.compatible);
  let best: ToolStatus | null = null;
  for (const s of compatible.length > 0 ? compatible : list) {
    if (
      best === null ||
      (s.version !== null &&
        (best.version === null || compareVersions(s.version, best.version) > 0))
    ) {
      best = s;
    }
  }
  return best;
}

function isUnder(p: string, root: string): boolean {
  const r = root.endsWith('/') ? root.slice(0, -1) : root;
  return r.length > 0 && (p === r || p.startsWith(`${r}/`));
}

export class ToolLocator {
  private readonly deps: ToolLocatorDeps;
  private readonly scannedRoots: readonly string[];
  private xcodeOk: Promise<boolean> | null = null;
  private probePath: Promise<string[]> | null = null;
  private readonly resolved = new Map<ToolName, ToolStatus>();

  constructor(deps: Partial<ToolLocatorDeps> = {}, options: ToolLocatorOptions = {}) {
    this.deps = { ...defaultDeps(), ...deps };
    this.scannedRoots = options.scannedRoots ?? [];
  }

  /** Fixed candidate list, in check order. */
  candidates(tool: ToolName): string[] {
    const dirs = [
      '/opt/homebrew/bin',
      '/usr/local/bin',
      '/usr/bin',
      ...(tool === 'docker' ? [DOCKER_APP_BIN] : []),
      path.join(this.deps.home, '.local/bin'),
    ];
    return dirs.map((d) => path.join(d, tool));
  }

  async locate(tool: ToolName): Promise<ToolStatus> {
    const status =
      tool === 'claude' ? await this.locateHighest(tool) : await this.locateFirst(tool);
    const result = tool === 'claude' ? withClaudeVersions(status) : status;
    this.resolved.set(tool, result);
    return result;
  }

  /** git and docker: the first acceptable candidate in order wins. */
  private async locateFirst(tool: ToolName): Promise<ToolStatus> {
    let accepted: string | null = null;
    for (const candidate of this.candidates(tool)) {
      accepted = await this.accept(tool, candidate);
      if (accepted) break;
    }
    if (!accepted) {
      for (const dir of await this.loginShellPath()) {
        accepted = await this.accept(tool, path.join(dir, tool));
        if (accepted) break;
      }
    }
    return accepted ? this.describe(tool, accepted) : notFound();
  }

  /**
   * claude: every candidate that passes the trust checks is described, and the highest
   * compatible version wins (ties keep check order). When none is compatible, the highest
   * version comes back with compatible:false so Settings can show the incompatibility note.
   */
  private async locateHighest(tool: ToolName): Promise<ToolStatus> {
    const seen = new Set<string>();
    const described: ToolStatus[] = [];
    const consider = async (candidate: string): Promise<void> => {
      const real = await this.accept(tool, candidate);
      if (!real || seen.has(real)) return;
      seen.add(real);
      described.push(await this.describe(tool, real));
    };
    for (const candidate of this.candidates(tool)) await consider(candidate);
    for (const dir of await this.loginShellPath()) await consider(path.join(dir, tool));
    return pickHighest(described) ?? notFound();
  }

  async locateAll(): Promise<Record<ToolName, ToolStatus>> {
    const git = await this.locate('git');
    const docker = await this.locate('docker');
    const claude = await this.locate('claude');
    return { git, docker, claude };
  }

  /**
   * Fixed PATH for the agent env: directories of the tools located so far (git first, so
   * the CLT shim is never what `git` resolves to), then the minimal system PATH.
   */
  agentPath(): string {
    const dirs: string[] = [];
    for (const tool of ['git', 'claude', 'docker'] as const) {
      const p = this.resolved.get(tool)?.path;
      if (p) {
        const dir = path.dirname(p);
        if (!dirs.includes(dir)) dirs.push(dir);
      }
    }
    for (const dir of MINIMAL_PATH.split(':')) if (!dirs.includes(dir)) dirs.push(dir);
    return dirs.join(':');
  }

  /** Returns the realpath to use, or null when the candidate is missing or untrusted. */
  private async accept(tool: ToolName, candidate: string): Promise<string | null> {
    if (!path.isAbsolute(candidate)) return null;
    let real: string;
    let st: FileStat;
    try {
      real = await this.deps.realpath(candidate);
      st = await this.deps.stat(real);
    } catch {
      return null;
    }
    if (tool === 'git' && (candidate === USR_BIN_GIT || real === USR_BIN_GIT)) {
      if (!(await this.xcodeSelectOk())) return null;
    }
    if (!st.isFile()) return null;
    if (st.uid !== this.deps.uid && st.uid !== 0) return null;
    if ((st.mode & 0o022) !== 0) return null;
    if ((st.mode & 0o111) === 0) return null;
    for (const p of [candidate, real]) {
      if (p.split('/').includes('node_modules')) return null;
      if (this.deps.tmpDirs.some((t) => isUnder(p, t))) return null;
      if (this.scannedRoots.some((r) => isUnder(p, r))) return null;
    }
    return real;
  }

  private xcodeSelectOk(): Promise<boolean> {
    this.xcodeOk ??= this.deps
      .exec(XCODE_SELECT, ['-p'], this.helperOpts(PROBE_TIMEOUT_MS))
      .then((r) => r.exitCode === 0 && r.stdout.trim().length > 0)
      .catch(() => false);
    return this.xcodeOk;
  }

  /** Absolute PATH entries from a login shell; [] when the probe fails. */
  private loginShellPath(): Promise<string[]> {
    this.probePath ??= (async () => {
      const shell = this.deps.shell;
      if (!path.isAbsolute(shell)) return [];
      try {
        const r = await this.deps.exec(
          shell,
          ['-l', '-c', `printf '%s%s%s' '${PROBE_START}' "$PATH" '${PROBE_END}'`],
          this.helperOpts(PROBE_TIMEOUT_MS),
        );
        if (r.exitCode !== 0 || r.timedOut) return [];
        const start = r.stdout.lastIndexOf(PROBE_START);
        const end = r.stdout.lastIndexOf(PROBE_END);
        if (start === -1 || end < start) return [];
        const raw = r.stdout.slice(start + PROBE_START.length, end);
        const seen = new Set<string>();
        for (const entry of raw.split(':')) {
          if (path.isAbsolute(entry) && !entry.includes('\0')) seen.add(path.normalize(entry));
        }
        return [...seen];
      } catch {
        return [];
      }
    })();
    return this.probePath;
  }

  private async describe(tool: ToolName, binary: string): Promise<ToolStatus> {
    let version: string | null = null;
    try {
      const r = await this.deps.exec(binary, ['--version'], this.helperOpts(VERSION_TIMEOUT_MS));
      if (r.exitCode === 0) version = parseVersion(r.stdout);
    } catch {
      version = null;
    }
    const compatible =
      version !== null && (tool !== 'claude' || compareVersions(version, CLAUDE_MIN_VERSION) >= 0);
    return { found: true, path: binary, version, compatible };
  }

  private helperOpts(timeoutMs: number): ExecHardenedOptions {
    return {
      env: { HOME: this.deps.home, PATH: MINIMAL_PATH, LANG: 'C' },
      cwd: this.deps.home,
      timeoutMs,
      maxBuffer: 1024 * 1024,
    };
  }
}

function withClaudeVersions(status: ToolStatus): ToolStatus {
  return {
    ...status,
    requiredVersion: CLAUDE_MIN_VERSION,
    recommendedVersion: RECOMMENDED_CLAUDE_VERSION,
  };
}

function notFound(): ToolStatus {
  return { found: false, path: null, version: null, compatible: false };
}
