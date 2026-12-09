import { describe, expect, it } from 'vitest';
import { displayArgv, displayArgvLines } from '../display-argv';

describe('displayArgv', () => {
  it('leaves plain arguments unquoted', () => {
    expect(displayArgv(['git', 'worktree', 'remove', '--', '/Users/mike/dev/app'])).toBe(
      'git worktree remove -- /Users/mike/dev/app',
    );
    expect(displayArgv(['docker', 'image', 'rm', '3f9a1c0b7d2e'])).toBe(
      'docker image rm 3f9a1c0b7d2e',
    );
    expect(displayArgv(['docker', 'builder', 'prune', '--filter=until=24h'])).toBe(
      'docker builder prune --filter=until=24h',
    );
  });

  it('quotes a path with spaces', () => {
    expect(displayArgv(['git', 'worktree', 'remove', '--', '/Users/mike/city fresno'])).toBe(
      "git worktree remove -- '/Users/mike/city fresno'",
    );
  });

  it('quotes an empty argument', () => {
    expect(displayArgv(['echo', ''])).toBe("echo ''");
  });

  it('escapes embedded single quotes', () => {
    expect(displayArgv(["it's here"])).toBe(`'it'\\''s here'`);
  });

  it('quotes shell metacharacters', () => {
    expect(displayArgv(['a;b', '$HOME', '`x`', 'a&b', '~', '*.log'])).toBe(
      "'a;b' '$HOME' '`x`' 'a&b' '~' '*.log'",
    );
  });

  it('shows control characters as escapes so they cannot break or hide a line', () => {
    expect(displayArgv(['/tmp/a\nb'])).toBe("$'/tmp/a\\nb'");
    expect(displayArgv(['x\ty\r'])).toBe("$'x\\ty\\r'");
    expect(displayArgv(['bell\u0007'])).toBe("$'bell\\x07'");
    expect(displayArgv(["q'\n\\"])).toBe("$'q\\'\\n\\\\'");
  });

  it('displays a command with no arguments as empty', () => {
    expect(displayArgv([])).toBe('');
  });
});

describe('displayArgvLines', () => {
  it('returns one line per command, in order', () => {
    expect(
      displayArgvLines([
        ['git', 'worktree', 'remove', '--', '/a b'],
        ['git', 'branch', '-d', 'feat'],
      ]),
    ).toEqual(["git worktree remove -- '/a b'", 'git branch -d feat']);
  });

  it('returns no lines for no commands', () => {
    expect(displayArgvLines([])).toEqual([]);
  });
});
