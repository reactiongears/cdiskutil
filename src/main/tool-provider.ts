// ToolLocator behind a small provider (spec 5.4): the located git, docker and claude, shared by the
// scan service, the plan registry, the cleanup executor, the agent host client and tools:status.
//
// A tool is never trusted from inside a scanned root, so the locator is built for the roots the
// settings name right now and rebuilt when they change. Results are cached per roots set;
// tools:status always locates fresh, so installing a tool shows up without a restart.
import type { ToolsStatus } from '@shared/contracts';
import { ToolLocator, type ToolLocatorDeps, type ToolName } from '@node/tool-locator';
import type { ToolPaths } from './scan/scan-service';

export interface ToolProviderOptions {
  /** Absolute roots the scanner walks (dev roots and added paths). */
  getScannedRoots: () => readonly string[];
  locatorDeps?: Partial<ToolLocatorDeps>;
}

type Located = Awaited<ReturnType<ToolLocator['locateAll']>>;

export interface ToolProvider {
  /** The ToolLocator surface the agent host client uses (always the current locator). */
  readonly locator: Pick<ToolLocator, 'locateAll' | 'agentPath'>;
  /** Fresh location of all three tools, for tools:status. */
  status(): Promise<ToolsStatus>;
  /** git and docker paths; cached, but git is looked up again while it has not been found. */
  getToolPaths(): Promise<ToolPaths>;
  /** The paths found so far (nulls before the first lookup). */
  currentPaths(): ToolPaths;
}

export function createToolProvider(options: ToolProviderOptions): ToolProvider {
  let cached: { key: string; locator: ToolLocator; located: Promise<Located> | null } | null = null;
  let paths: ToolPaths = { gitPath: null, dockerPath: null };

  function current() {
    const roots = [...new Set(options.getScannedRoots())].sort();
    const key = roots.join('\0');
    if (cached === null || cached.key !== key) {
      cached = {
        key,
        locator: new ToolLocator(options.locatorDeps ?? {}, { scannedRoots: roots }),
        located: null,
      };
    }
    return cached;
  }

  async function locateAll(fresh: boolean): Promise<Located> {
    const entry = current();
    if (fresh || entry.located === null) {
      const attempt = entry.locator.locateAll();
      entry.located = attempt;
      attempt.catch(() => {
        if (entry.located === attempt) entry.located = null;
      });
    }
    const located = await (entry.located as Promise<Located>);
    paths = { gitPath: located.git.path, dockerPath: located.docker.path };
    return located;
  }

  return {
    locator: {
      locateAll: () => locateAll(false),
      agentPath: () => current().locator.agentPath(),
    },
    async status() {
      const located = await locateAll(true);
      const pick = (name: ToolName) => ({ ...located[name] });
      return { git: pick('git'), docker: pick('docker'), claude: pick('claude') };
    },
    async getToolPaths() {
      await locateAll(paths.gitPath === null);
      return paths;
    },
    currentPaths: () => paths,
  };
}
