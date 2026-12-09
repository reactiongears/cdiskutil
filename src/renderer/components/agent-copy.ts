import type { ToolStatus } from '@shared/contracts';
import { compareVersions } from '@lib/version/compare-versions';

const DEFAULT_REQUIRED = '2.1.311';

/** True when claude is installed and usable but older than the SDK's recommended version. */
export function isBelowRecommended(tool: ToolStatus | null): boolean {
  return (
    tool !== null &&
    tool.found &&
    tool.compatible &&
    tool.version !== null &&
    tool.recommendedVersion !== undefined &&
    compareVersions(tool.version, tool.recommendedVersion) < 0
  );
}

/**
 * Why the Claude agent cannot run, in words the user can act on. `tool` is the claude entry of
 * tools:status, or null while it is unknown (not loaded yet, or the call failed).
 */
export function agentUnavailableCopy(tool: ToolStatus | null, fallback: string): string {
  if (tool === null) return fallback;
  if (!tool.found) return 'Install Claude Code (the `claude` CLI) and sign in.';
  if (!tool.compatible) {
    const required = tool.requiredVersion ?? DEFAULT_REQUIRED;
    return tool.version === null
      ? `cdiskutil couldn't read your Claude Code version; it needs ${required} or newer. Run \`claude update\`.`
      : `Your Claude Code is version ${tool.version}; cdiskutil needs ${required} or newer. Run \`claude update\`.`;
  }
  return fallback;
}
