// Parser for `git status --porcelain=v2 -z` (spec 4.1). Pure.
//
// Entries are NUL-terminated. Rename / copy entries (`2 ...`) carry the original path as
// an extra NUL-separated field. Paths may contain spaces and newlines.
import { GitParseError } from './parse-worktree-list';

export interface StatusCounts {
  /** Ordinary changed entries (`1`). */
  changed: number;
  /** Renamed or copied entries (`2`). */
  renamed: number;
  /** Unmerged entries (`u`). */
  unmerged: number;
  /** Untracked entries (`?`). */
  untracked: number;
  /** Ignored entries (`!`), only present with --ignored; not part of total. */
  ignored: number;
  /** changed + renamed + unmerged + untracked: the dirty file count. */
  total: number;
}

/** Counts status entries. Throws GitParseError on an unknown entry type. */
export function parseStatusPorcelainV2(output: string): StatusCounts {
  const counts: StatusCounts = {
    changed: 0,
    renamed: 0,
    unmerged: 0,
    untracked: 0,
    ignored: 0,
    total: 0,
  };
  if (output !== '' && !output.endsWith('\0')) throw new GitParseError('truncated status output');
  const tokens = output.split('\0');
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i] as string;
    if (token === '') continue;
    const type = token.slice(0, 2);
    switch (type) {
      case '# ':
        break;
      case '1 ':
        counts.changed += 1;
        break;
      case '2 ':
        counts.renamed += 1;
        // The next field is the original path, which is not an entry of its own.
        if (i + 1 >= tokens.length || tokens[i + 1] === '') {
          throw new GitParseError('rename entry without its source');
        }
        i += 1;
        break;
      case 'u ':
        counts.unmerged += 1;
        break;
      case '? ':
        counts.untracked += 1;
        break;
      case '! ':
        counts.ignored += 1;
        break;
      default:
        throw new GitParseError(`unknown status entry "${type}"`);
    }
  }
  counts.total = counts.changed + counts.renamed + counts.unmerged + counts.untracked;
  return counts;
}
