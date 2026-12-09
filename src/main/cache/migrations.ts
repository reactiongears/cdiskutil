import type { DatabaseSync } from 'node:sqlite';

export interface Migration {
  /** Target PRAGMA user_version once this step has run. Must be strictly increasing from 1. */
  readonly version: number;
  readonly up: (db: DatabaseSync) => void;
}

/** audit_log is append-only: the triggers make raw UPDATE/DELETE fail even from inside the app. */
const V1_SCHEMA = `
CREATE TABLE worktree_scan (
  item_id TEXT PRIMARY KEY,
  path TEXT NOT NULL,
  repo_common_dir TEXT NOT NULL,
  head_sha TEXT NOT NULL,
  branch TEXT,
  flags_json TEXT NOT NULL,
  size_bytes INTEGER,
  breakdown_json TEXT NOT NULL,
  last_modified INTEGER NOT NULL,
  scanned_at INTEGER NOT NULL
);
CREATE TABLE summary (
  item_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  one_line TEXT NOT NULL,
  full TEXT NOT NULL,
  generated_at INTEGER NOT NULL,
  PRIMARY KEY (item_id, fingerprint)
);
CREATE TABLE docker_item (
  kind TEXT NOT NULL,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  size_bytes INTEGER,
  meta_json TEXT NOT NULL,
  verdict TEXT NOT NULL,
  scanned_at INTEGER NOT NULL,
  PRIMARY KEY (kind, id)
);
CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL
);
CREATE TABLE audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  plan_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  argv_json TEXT NOT NULL,
  result TEXT NOT NULL
);
CREATE TRIGGER audit_log_no_update BEFORE UPDATE ON audit_log
BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
CREATE TRIGGER audit_log_no_delete BEFORE DELETE ON audit_log
BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
`;

export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    up: (db) => {
      db.exec(V1_SCHEMA);
    },
  },
];

export const LATEST_SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1]?.version ?? 0;

export class SchemaTooNewError extends Error {
  constructor(
    readonly found: number,
    readonly supported: number,
  ) {
    super(`cache schema version ${found} is newer than supported ${supported}`);
    this.name = 'SchemaTooNewError';
  }
}

export function getUserVersion(db: DatabaseSync): number {
  const row = db.prepare('PRAGMA user_version').get() as { user_version: number } | undefined;
  return row?.user_version ?? 0;
}

/**
 * Applies every pending migration inside ONE transaction. PRAGMA user_version is stored in the
 * database header and rolls back with the transaction, so a throw midway leaves the version (and
 * every table the earlier steps created) exactly as it was.
 */
export function runMigrations(
  db: DatabaseSync,
  migrations: readonly Migration[] = MIGRATIONS,
): void {
  const latest = migrations[migrations.length - 1]?.version ?? 0;
  const current = getUserVersion(db);
  if (current > latest) throw new SchemaTooNewError(current, latest);
  const pending = migrations.filter((m) => m.version > current);
  if (pending.length === 0) return;

  db.exec('BEGIN IMMEDIATE');
  try {
    for (const migration of pending) {
      migration.up(db);
      // PRAGMA does not accept bound parameters; version is a trusted integer from our own list.
      db.exec(`PRAGMA user_version = ${Math.trunc(migration.version)}`);
    }
    db.exec('COMMIT');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // The connection already rolled back (e.g. after SQLITE_FULL); the original error matters.
    }
    throw err;
  }
}
