// Parser for `git worktree list --porcelain -z` (spec 4.1). Pure.
//
// With -z every attribute line ends in NUL and every record ends with an extra NUL (an
// empty attribute). Paths and lock / prunable reasons may contain spaces and newlines.

export interface WorktreeRecord {
  /** Worktree path exactly as git reports it. */
  path: string;
  /** HEAD object id; null when the record has no HEAD line (bare). */
  head: string | null;
  /** Full ref name (e.g. refs/heads/main); null when detached or bare. */
  branch: string | null;
  bare: boolean;
  detached: boolean;
  locked: boolean;
  /** Lock reason; null when unlocked or locked without a reason. */
  lockReason: string | null;
  prunable: boolean;
  /** Prunable reason; null when not prunable or no reason given. */
  prunableReason: string | null;
}

/** Thrown when the porcelain output is not in the expected shape. */
export class GitParseError extends Error {
  constructor(message: string) {
    super(`git output not understood: ${message}`);
    this.name = 'GitParseError';
  }
}

function splitAttr(token: string): { key: string; value: string | null } {
  const space = token.indexOf(' ');
  if (space === -1) return { key: token, value: null };
  return { key: token.slice(0, space), value: token.slice(space + 1) };
}

function emptyRecord(path: string): WorktreeRecord {
  return {
    path,
    head: null,
    branch: null,
    bare: false,
    detached: false,
    locked: false,
    lockReason: null,
    prunable: false,
    prunableReason: null,
  };
}

/**
 * Parses NUL-separated worktree records. The first record is the primary worktree.
 * Unknown attributes are ignored; a record that does not start with `worktree <path>`
 * throws GitParseError (the caller fails closed).
 */
export function parseWorktreeList(output: string): WorktreeRecord[] {
  // Every record ends with an empty attribute, so complete output ends in two NULs.
  if (output !== '' && !output.endsWith('\0\0')) {
    throw new GitParseError('truncated worktree list');
  }
  const records: WorktreeRecord[] = [];
  let current: WorktreeRecord | null = null;

  for (const token of output.split('\0')) {
    if (token === '') {
      if (current) records.push(current);
      current = null;
      continue;
    }
    const { key, value } = splitAttr(token);
    if (current === null) {
      if (key !== 'worktree' || value === null || value === '') {
        throw new GitParseError(`expected a worktree line, got "${key}"`);
      }
      current = emptyRecord(value);
      continue;
    }
    switch (key) {
      case 'worktree':
        throw new GitParseError('worktree line inside a record');
      case 'HEAD':
        current.head = value;
        break;
      case 'branch':
        current.branch = value;
        break;
      case 'bare':
        current.bare = true;
        break;
      case 'detached':
        current.detached = true;
        break;
      case 'locked':
        current.locked = true;
        current.lockReason = value;
        break;
      case 'prunable':
        current.prunable = true;
        current.prunableReason = value;
        break;
      default:
        break;
    }
  }
  // Output must end with the record terminator; a dangling record means truncation.
  if (current !== null) throw new GitParseError('truncated worktree record');
  return records;
}
