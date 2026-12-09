import { describe, expect, it } from 'vitest';
import {
  parseForEachRef,
  parseUpstreamTrack,
  resolveDefaultBranch,
  type RefRecord,
} from '../parse-refs';
import { parseStatusPorcelainV2 } from '../parse-status';
import { GitParseError, parseWorktreeList } from '../parse-worktree-list';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);

const z = (...fields: string[]): string => fields.map((f) => `${f}\0`).join('');

describe('parseWorktreeList', () => {
  it('parses primary, linked, detached, locked and prunable records', () => {
    const out =
      z('worktree /repo', `HEAD ${A}`, 'branch refs/heads/main', '') +
      z('worktree /wt/with space', `HEAD ${B}`, 'branch refs/heads/feat', '') +
      z('worktree /wt/det', `HEAD ${A}`, 'detached', 'locked on usb\ndrive', '') +
      z('worktree /wt/lock-no-reason', `HEAD ${A}`, 'branch refs/heads/x', 'locked', '') +
      z(
        'worktree /wt/gone',
        `HEAD ${A}`,
        'branch refs/heads/g',
        'prunable gitdir file points to non-existent location',
        '',
      );
    const recs = parseWorktreeList(out);
    expect(recs).toHaveLength(5);
    expect(recs[0]).toEqual({
      path: '/repo',
      head: A,
      branch: 'refs/heads/main',
      bare: false,
      detached: false,
      locked: false,
      lockReason: null,
      prunable: false,
      prunableReason: null,
    });
    expect(recs[1]?.path).toBe('/wt/with space');
    expect(recs[2]).toMatchObject({
      detached: true,
      branch: null,
      locked: true,
      lockReason: 'on usb\ndrive',
    });
    expect(recs[3]).toMatchObject({ locked: true, lockReason: null });
    expect(recs[4]).toMatchObject({
      prunable: true,
      prunableReason: 'gitdir file points to non-existent location',
    });
  });

  it('handles paths with newlines and bare records', () => {
    const out =
      z('worktree /bare.git', 'bare', '') +
      z('worktree /wt/new\nline', `HEAD ${A}`, 'detached', '');
    const recs = parseWorktreeList(out);
    expect(recs[0]).toMatchObject({ path: '/bare.git', bare: true, head: null });
    expect(recs[1]).toMatchObject({ path: '/wt/new\nline', detached: true });
  });

  it('ignores unknown attributes', () => {
    expect(parseWorktreeList(z('worktree /r', `HEAD ${A}`, 'future-thing yes', ''))).toHaveLength(
      1,
    );
  });

  it('returns no records for empty output', () => {
    expect(parseWorktreeList('')).toEqual([]);
  });

  it('throws on malformed or truncated output', () => {
    expect(() => parseWorktreeList(z(`HEAD ${A}`, ''))).toThrow(GitParseError);
    expect(() => parseWorktreeList(z('worktree /r', `HEAD ${A}`))).toThrow(GitParseError);
    expect(() => parseWorktreeList(`worktree /r\0HEAD ${A}`)).toThrow(GitParseError);
    expect(() => parseWorktreeList(z('worktree', ''))).toThrow(GitParseError);
    expect(() => parseWorktreeList(z('worktree /r', 'worktree /s', ''))).toThrow(GitParseError);
  });
});

describe('parseStatusPorcelainV2', () => {
  it('is zero for a clean tree', () => {
    expect(parseStatusPorcelainV2('').total).toBe(0);
  });

  it('counts each entry type; rename source paths are not entries', () => {
    const out = z(
      '# branch.oid ' + A,
      `1 .M N... 100644 100644 100644 ${A} ${A} file with space`,
      `2 R. N... 100644 100644 100644 ${A} ${A} R100 new name`,
      'old\nname',
      `u UU N... 100644 100644 100644 100644 ${A} ${A} ${A} conflict.txt`,
      '? untracked\nwith newline',
      '! ignored',
    );
    expect(parseStatusPorcelainV2(out)).toEqual({
      changed: 1,
      renamed: 1,
      unmerged: 1,
      untracked: 1,
      ignored: 1,
      total: 4,
    });
  });

  it('throws on unknown entries and truncation', () => {
    expect(() => parseStatusPorcelainV2(z('X what'))).toThrow(GitParseError);
    expect(() => parseStatusPorcelainV2('? no-terminator')).toThrow(GitParseError);
    expect(() =>
      parseStatusPorcelainV2(z(`2 R. N... 100644 100644 100644 ${A} ${A} R100 new`)),
    ).toThrow(GitParseError);
  });
});

describe('parseForEachRef', () => {
  const line = (...f: string[]): string => f.join('\0');

  it('parses NUL-separated fields', () => {
    const out = [
      line('refs/heads/main', A, 'refs/remotes/origin/main', '', ''),
      line('refs/heads/feat', B, '', '', ''),
      line('refs/remotes/origin/HEAD', A, '', '', 'refs/remotes/origin/main'),
      line('refs/remotes/origin/main', A, '', '', ''),
      '',
    ].join('\n');
    const refs = parseForEachRef(out);
    expect(refs).toHaveLength(4);
    expect(refs[0]).toEqual({
      refname: 'refs/heads/main',
      objectname: A,
      upstream: 'refs/remotes/origin/main',
      track: '',
      symref: null,
    });
    expect(refs[1]?.upstream).toBeNull();
    expect(refs[2]?.symref).toBe('refs/remotes/origin/main');
  });

  it('throws on a wrong field count', () => {
    expect(() => parseForEachRef(line('refs/heads/x', A))).toThrow(GitParseError);
  });
});

describe('parseUpstreamTrack', () => {
  const up = 'refs/remotes/origin/x';
  it.each([
    ['', { ahead: 0, behind: 0 }],
    ['[ahead 3]', { ahead: 3, behind: 0 }],
    ['[behind 2]', { ahead: 0, behind: 2 }],
    ['[ahead 1, behind 4]', { ahead: 1, behind: 4 }],
    ['[gone]', null],
    ['[weird]', null],
    ['[]', null],
    ['[, behind 1]', null],
  ])('%j', (track, expected) => {
    expect(parseUpstreamTrack(up, track)).toEqual(expected);
  });

  it('is null without an upstream', () => {
    expect(parseUpstreamTrack(null, '')).toBeNull();
  });
});

describe('resolveDefaultBranch', () => {
  const ref = (refname: string, symref: string | null = null, oid = A): RefRecord => ({
    refname,
    objectname: oid,
    upstream: null,
    track: '',
    symref,
  });

  it('prefers origin/HEAD target', () => {
    const refs = [
      ref('refs/remotes/origin/HEAD', 'refs/remotes/origin/develop', B),
      ref('refs/remotes/origin/develop', null, B),
      ref('refs/remotes/origin/main'),
    ];
    expect(resolveDefaultBranch(refs)).toEqual({
      name: 'develop',
      ref: 'refs/remotes/origin/develop',
      oid: B,
    });
  });

  it('falls back to origin/main then origin/master', () => {
    expect(resolveDefaultBranch([ref('refs/remotes/origin/main')])?.name).toBe('main');
    expect(resolveDefaultBranch([ref('refs/remotes/origin/master')])?.name).toBe('master');
    expect(
      resolveDefaultBranch([
        ref('refs/remotes/origin/HEAD', 'refs/remotes/origin/missing'),
        ref('refs/remotes/origin/master'),
      ])?.name,
    ).toBe('master');
  });

  it('is null when undetectable', () => {
    expect(resolveDefaultBranch([])).toBeNull();
    expect(
      resolveDefaultBranch([ref('refs/remotes/origin/trunk'), ref('refs/heads/main')]),
    ).toBeNull();
    expect(resolveDefaultBranch([ref('refs/remotes/upstream/main')])).toBeNull();
    expect(resolveDefaultBranch([ref('refs/remotes/origin/main', null, 'not-an-oid')])).toBeNull();
  });
});
