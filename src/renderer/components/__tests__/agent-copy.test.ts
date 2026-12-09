import { describe, expect, it } from 'vitest';
import type { ToolStatus } from '@shared/contracts';
import { agentUnavailableCopy, isBelowRecommended } from '../agent-copy';

const ok: ToolStatus = {
  found: true,
  path: '/usr/local/bin/claude',
  version: '2.1.400',
  compatible: true,
  requiredVersion: '2.1.311',
  recommendedVersion: '2.1.337',
};
const FALLBACK = 'fallback';

describe('agentUnavailableCopy', () => {
  it('uses the fallback while the tool status is unknown or claude is fine', () => {
    expect(agentUnavailableCopy(null, FALLBACK)).toBe(FALLBACK);
    expect(agentUnavailableCopy(ok, FALLBACK)).toBe(FALLBACK);
  });

  it('asks to install when claude is not found', () => {
    const missing: ToolStatus = {
      ...ok,
      found: false,
      path: null,
      version: null,
      compatible: false,
    };
    expect(agentUnavailableCopy(missing, FALLBACK)).toBe(
      'Install Claude Code (the `claude` CLI) and sign in.',
    );
  });

  it('names the found and required versions when too old', () => {
    expect(agentUnavailableCopy({ ...ok, version: '2.1.300', compatible: false }, FALLBACK)).toBe(
      'Your Claude Code is version 2.1.300; cdiskutil needs 2.1.311 or newer. Run `claude update`.',
    );
  });

  it('handles an unreadable version', () => {
    expect(agentUnavailableCopy({ ...ok, version: null, compatible: false }, FALLBACK)).toContain(
      "couldn't read your Claude Code version",
    );
  });
});

describe('isBelowRecommended', () => {
  it('is true only for a usable claude older than the recommended version', () => {
    expect(isBelowRecommended({ ...ok, version: '2.1.320' })).toBe(true);
    expect(isBelowRecommended({ ...ok, version: '2.1.337' })).toBe(false);
    expect(isBelowRecommended({ ...ok, version: '2.1.300', compatible: false })).toBe(false);
    expect(isBelowRecommended({ ...ok, recommendedVersion: undefined, version: '2.1.320' })).toBe(
      false,
    );
    expect(isBelowRecommended(null)).toBe(false);
  });
});
