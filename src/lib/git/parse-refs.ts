// Parser for the per-repo `git for-each-ref` read (spec 4.1). Pure.
//
// The format below separates fields with NUL; records are newline-separated, which is
// safe because ref names cannot contain control characters (git check-ref-format).
import { GitParseError } from './parse-worktree-list';

/** The --format argument the parser expects. */
export const FOR_EACH_REF_FORMAT =
  '--format=%(refname)%00%(objectname)%00%(upstream)%00%(upstream:track)%00%(symref)';

export interface RefRecord {
  /** Full ref name, e.g. refs/heads/main or refs/remotes/origin/HEAD. */
  refname: string;
  objectname: string;
  /** Full upstream ref name; null when none is configured. */
  upstream: string | null;
  /** Raw %(upstream:track) value, e.g. "[ahead 1, behind 2]", "[gone]" or "". */
  track: string;
  /** Target of a symbolic ref; null for ordinary refs. */
  symref: string | null;
}

export interface AheadBehind {
  ahead: number;
  behind: number;
}

const FIELD_COUNT = 5;

export function parseForEachRef(output: string): RefRecord[] {
  const records: RefRecord[] = [];
  for (const line of output.split('\n')) {
    if (line === '') continue;
    const fields = line.split('\0');
    if (fields.length !== FIELD_COUNT) {
      throw new GitParseError(`for-each-ref line has ${fields.length} fields`);
    }
    const [refname, objectname, upstream, track, symref] = fields as [
      string,
      string,
      string,
      string,
      string,
    ];
    if (refname === '') throw new GitParseError('for-each-ref line without a ref name');
    records.push({
      refname,
      objectname,
      upstream: upstream === '' ? null : upstream,
      track,
      symref: symref === '' ? null : symref,
    });
  }
  return records;
}

const TRACK_RE = /^\[(?:ahead (\d+))?(?:, )?(?:behind (\d+))?\]$/;

/**
 * Ahead/behind from %(upstream:track). Returns null when there is no upstream, the
 * upstream is gone, or the value is not understood. An upstream that is in sync
 * reports "" and yields 0/0.
 */
export function parseUpstreamTrack(upstream: string | null, track: string): AheadBehind | null {
  if (upstream === null) return null;
  if (track === '') return { ahead: 0, behind: 0 };
  if (track === '[gone]') return null;
  const m = TRACK_RE.exec(track);
  if (!m || (m[1] === undefined && m[2] === undefined)) return null;
  // "[, behind 1]" style malformations: a separator needs both halves.
  if (track.includes(', ') && (m[1] === undefined || m[2] === undefined)) return null;
  return {
    ahead: m[1] === undefined ? 0 : Number(m[1]),
    behind: m[2] === undefined ? 0 : Number(m[2]),
  };
}

export const OID_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export interface DefaultBranch {
  /** Short name, e.g. "main". */
  name: string;
  /** Full remote-tracking ref, e.g. refs/remotes/origin/main. */
  ref: string;
  oid: string;
}

/**
 * origin/HEAD's target, else origin/main, else origin/master, else null (undetectable).
 * The chosen ref must itself be present with a valid object id.
 */
export function resolveDefaultBranch(refs: readonly RefRecord[]): DefaultBranch | null {
  const byName = new Map(refs.map((r) => [r.refname, r]));
  const prefix = 'refs/remotes/origin/';
  const candidates: string[] = [];
  const head = byName.get(`${prefix}HEAD`);
  if (head?.symref?.startsWith(prefix)) candidates.push(head.symref);
  candidates.push(`${prefix}main`, `${prefix}master`);
  for (const ref of candidates) {
    const rec = byName.get(ref);
    if (rec && rec.symref === null && OID_RE.test(rec.objectname)) {
      return { name: ref.slice(prefix.length), ref, oid: rec.objectname };
    }
  }
  return null;
}
