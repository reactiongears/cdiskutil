import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isFresh } from './freshness';
import { runMigrations, SchemaTooNewError } from './migrations';

// Driver: node:sqlite (decision recorded in docs/dependencies.md, enforced by `npm run probe:sqlite`).
// This module never deletes files: a corrupt database is quarantined by rename only.

export const DB_FILE_NAME = 'cdu.db';
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;

export interface WorktreeScanRow {
  itemId: string;
  path: string;
  repoCommonDir: string;
  headSha: string;
  branch: string | null;
  flagsJson: string;
  sizeBytes: number | null;
  breakdownJson: string;
  lastModified: number;
  scannedAt: number;
}

export interface SummaryRow {
  itemId: string;
  fingerprint: string;
  oneLine: string;
  full: string;
  generatedAt: number;
}

export interface DockerItemRow {
  kind: string;
  id: string;
  name: string;
  sizeBytes: number | null;
  /** Field allowlist only; never Config.Env, labels or mount source paths. */
  metaJson: string;
  verdict: string;
  scannedAt: number;
}

export interface AuditEntry {
  ts: number;
  planId: string;
  itemId: string;
  argvJson: string;
  result: string;
}

export interface AuditRecord extends AuditEntry {
  id: number;
}

export interface ScanCompletion {
  /** True only when the scan ran to the end. */
  complete: boolean;
  cancelled: boolean;
  /** Every worktree item id seen by this scan. */
  worktreeItemIds: readonly string[];
  /** Every Docker (kind, id) seen by this scan; omit when Docker was unavailable so rows are kept. */
  dockerKeys?: readonly { kind: string; id: string }[];
}

export interface GcResult {
  ran: boolean;
  worktreesRemoved: number;
  dockerRemoved: number;
  summariesRemoved: number;
}

export interface CacheStore {
  /** True when a corrupt cache was quarantined and recreated: the caller must scan from scratch. */
  readonly needsRescan: boolean;
  markRescanned(): void;

  /** Fresh rows only (scanned_at < 24 h ago). A stale row reads as a miss. */
  getWorktreeScan(itemId: string): WorktreeScanRow | undefined;
  listWorktreeScans(): WorktreeScanRow[];
  putWorktreeScan(row: WorktreeScanRow): void;
  invalidateWorktreeScans(itemIds: readonly string[]): void;

  getDockerItem(kind: string, id: string): DockerItemRow | undefined;
  listDockerItems(): DockerItemRow[];
  putDockerItem(row: DockerItemRow): void;
  invalidateDockerItems(keys: readonly { kind: string; id: string }[]): void;

  /** Reused regardless of age while the fingerprint is unchanged. */
  getSummary(itemId: string, fingerprint: string): SummaryRow | undefined;
  putSummary(row: SummaryRow): void;

  getSetting(key: string): string | undefined;
  setSetting(key: string, valueJson: string): void;

  /** audit_log is append-only: append and list are the only operations. */
  appendAudit(entry: AuditEntry): number;
  listAudit(options?: { planId?: string; limit?: number }): AuditRecord[];

  /** Called by the scan service only after a complete, non-cancelled scan. */
  gcOrphans(scan: ScanCompletion): GcResult;

  /** Current PRAGMA journal_mode (expected "wal"). */
  journalMode(): string;
  close(): void;
}

export interface OpenCacheStoreOptions {
  /** App userData directory (created or chmodded to 0700). Injectable for tests. */
  userDataDir: string;
  /** Injectable clock, epoch milliseconds. */
  now?: () => number;
  /** File name inside userDataDir. */
  fileName?: string;
}

interface Row {
  [column: string]: unknown;
}

function isCorruptionError(err: unknown): boolean {
  if (err instanceof SchemaTooNewError) return true;
  if (typeof err !== 'object' || err === null) return false;
  const { errcode, message } = err as { errcode?: unknown; message?: unknown };
  // SQLITE_CORRUPT = 11, SQLITE_NOTADB = 26
  if (errcode === 11 || errcode === 26) return true;
  return typeof message === 'string' && /not a database|malformed|corrupt/i.test(message);
}

function chmodIfExists(file: string, mode: number): void {
  try {
    fs.chmodSync(file, mode);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
}

function prepareFiles(userDataDir: string, dbPath: string): void {
  fs.mkdirSync(userDataDir, { recursive: true, mode: DIR_MODE });
  fs.chmodSync(userDataDir, DIR_MODE);
  // Pre-create with 0600 so SQLite never creates the file with a umask-derived mode.
  fs.closeSync(fs.openSync(dbPath, 'a', FILE_MODE));
  fs.chmodSync(dbPath, FILE_MODE);
}

const SQLITE_MAGIC = Buffer.from('SQLite format 3\0', 'latin1');

/** An empty file is a fresh database; anything else must start with the SQLite header. */
function hasValidHeader(dbPath: string): boolean {
  const fd = fs.openSync(dbPath, 'r');
  try {
    const head = Buffer.alloc(SQLITE_MAGIC.length);
    const read = fs.readSync(fd, head, 0, head.length, 0);
    return read === 0 || (read === head.length && head.equals(SQLITE_MAGIC));
  } finally {
    fs.closeSync(fd);
  }
}

function openDatabase(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath);
  try {
    // First statement: a non-database file fails here with SQLITE_NOTADB.
    db.exec('PRAGMA journal_mode = WAL');
    const check = db.prepare('PRAGMA quick_check').get() as Row | undefined;
    if (check && check.quick_check !== 'ok') throw new Error('database disk image is malformed');
    db.exec('PRAGMA synchronous = NORMAL');
    runMigrations(db);
    for (const suffix of ['-wal', '-shm']) chmodIfExists(dbPath + suffix, FILE_MODE);
    return db;
  } catch (err) {
    try {
      db.close();
    } catch {
      // Closing a connection that failed to open cleanly can throw; the original error matters.
    }
    throw err;
  }
}

/** Renames the database and its WAL sidecars out of the way. Never deletes anything. */
function quarantine(dbPath: string, now: number): void {
  const stamp = new Date(now).toISOString().replace(/[:.]/g, '-');
  const target = `${dbPath}.corrupt-${stamp}`;
  fs.renameSync(dbPath, target);
  for (const suffix of ['-wal', '-shm']) {
    try {
      fs.renameSync(dbPath + suffix, target + suffix);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }
}

export function openCacheStore(options: OpenCacheStoreOptions): CacheStore {
  const clock = options.now ?? Date.now;
  const dbPath = path.join(options.userDataDir, options.fileName ?? DB_FILE_NAME);

  let needsRescan = false;
  prepareFiles(options.userDataDir, dbPath);
  let db: DatabaseSync;
  try {
    // Check the header first so SQLite never opens (and discards the WAL of) a non-database file;
    // quarantine then keeps the file and its sidecars intact for inspection.
    if (!hasValidHeader(dbPath)) throw new Error('file is not a database');
    db = openDatabase(dbPath);
  } catch (err) {
    if (!isCorruptionError(err)) throw err;
    quarantine(dbPath, clock());
    prepareFiles(options.userDataDir, dbPath);
    db = openDatabase(dbPath);
    needsRescan = true;
  }
  return new SqliteCacheStore(db, clock, needsRescan);
}

const asNumber = (v: unknown): number => Number(v);
const asNullableNumber = (v: unknown): number | null => (v === null ? null : Number(v));
const asString = (v: unknown): string => String(v);
const asNullableString = (v: unknown): string | null => (v === null ? null : String(v));

function toWorktreeScan(r: Row): WorktreeScanRow {
  return {
    itemId: asString(r.item_id),
    path: asString(r.path),
    repoCommonDir: asString(r.repo_common_dir),
    headSha: asString(r.head_sha),
    branch: asNullableString(r.branch),
    flagsJson: asString(r.flags_json),
    sizeBytes: asNullableNumber(r.size_bytes),
    breakdownJson: asString(r.breakdown_json),
    lastModified: asNumber(r.last_modified),
    scannedAt: asNumber(r.scanned_at),
  };
}

function toDockerItem(r: Row): DockerItemRow {
  return {
    kind: asString(r.kind),
    id: asString(r.id),
    name: asString(r.name),
    sizeBytes: asNullableNumber(r.size_bytes),
    metaJson: asString(r.meta_json),
    verdict: asString(r.verdict),
    scannedAt: asNumber(r.scanned_at),
  };
}

class SqliteCacheStore implements CacheStore {
  constructor(
    private readonly db: DatabaseSync,
    private readonly clock: () => number,
    private rescan: boolean,
  ) {}

  get needsRescan(): boolean {
    return this.rescan;
  }

  markRescanned(): void {
    this.rescan = false;
  }

  private transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Already rolled back by SQLite.
      }
      throw err;
    }
  }

  private fresh(scannedAt: number): boolean {
    return isFresh(scannedAt, this.clock());
  }

  getWorktreeScan(itemId: string): WorktreeScanRow | undefined {
    const r = this.db.prepare('SELECT * FROM worktree_scan WHERE item_id = ?').get(itemId);
    if (!r) return undefined;
    const row = toWorktreeScan(r);
    return this.fresh(row.scannedAt) ? row : undefined;
  }

  listWorktreeScans(): WorktreeScanRow[] {
    return this.db
      .prepare('SELECT * FROM worktree_scan ORDER BY item_id')
      .all()
      .map(toWorktreeScan)
      .filter((row) => this.fresh(row.scannedAt));
  }

  putWorktreeScan(row: WorktreeScanRow): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO worktree_scan
         (item_id, path, repo_common_dir, head_sha, branch, flags_json, size_bytes, breakdown_json, last_modified, scanned_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.itemId,
        row.path,
        row.repoCommonDir,
        row.headSha,
        row.branch,
        row.flagsJson,
        row.sizeBytes,
        row.breakdownJson,
        row.lastModified,
        row.scannedAt,
      );
  }

  invalidateWorktreeScans(itemIds: readonly string[]): void {
    this.transaction(() => {
      const stmt = this.db.prepare('DELETE FROM worktree_scan WHERE item_id = ?');
      for (const id of itemIds) stmt.run(id);
    });
  }

  getDockerItem(kind: string, id: string): DockerItemRow | undefined {
    const r = this.db.prepare('SELECT * FROM docker_item WHERE kind = ? AND id = ?').get(kind, id);
    if (!r) return undefined;
    const row = toDockerItem(r);
    return this.fresh(row.scannedAt) ? row : undefined;
  }

  listDockerItems(): DockerItemRow[] {
    return this.db
      .prepare('SELECT * FROM docker_item ORDER BY kind, id')
      .all()
      .map(toDockerItem)
      .filter((row) => this.fresh(row.scannedAt));
  }

  putDockerItem(row: DockerItemRow): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO docker_item (kind, id, name, size_bytes, meta_json, verdict, scanned_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(row.kind, row.id, row.name, row.sizeBytes, row.metaJson, row.verdict, row.scannedAt);
  }

  invalidateDockerItems(keys: readonly { kind: string; id: string }[]): void {
    this.transaction(() => {
      const stmt = this.db.prepare('DELETE FROM docker_item WHERE kind = ? AND id = ?');
      for (const k of keys) stmt.run(k.kind, k.id);
    });
  }

  getSummary(itemId: string, fingerprint: string): SummaryRow | undefined {
    const r = this.db
      .prepare('SELECT * FROM summary WHERE item_id = ? AND fingerprint = ?')
      .get(itemId, fingerprint);
    if (!r) return undefined;
    return {
      itemId: asString(r.item_id),
      fingerprint: asString(r.fingerprint),
      oneLine: asString(r.one_line),
      full: asString(r.full),
      generatedAt: asNumber(r.generated_at),
    };
  }

  putSummary(row: SummaryRow): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO summary (item_id, fingerprint, one_line, full, generated_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(row.itemId, row.fingerprint, row.oneLine, row.full, row.generatedAt);
  }

  getSetting(key: string): string | undefined {
    const r = this.db.prepare('SELECT value_json FROM settings WHERE key = ?').get(key);
    return r ? asString(r.value_json) : undefined;
  }

  setSetting(key: string, valueJson: string): void {
    this.db
      .prepare('INSERT OR REPLACE INTO settings (key, value_json) VALUES (?, ?)')
      .run(key, valueJson);
  }

  appendAudit(entry: AuditEntry): number {
    const res = this.db
      .prepare(
        'INSERT INTO audit_log (ts, plan_id, item_id, argv_json, result) VALUES (?, ?, ?, ?, ?)',
      )
      .run(entry.ts, entry.planId, entry.itemId, entry.argvJson, entry.result);
    return Number(res.lastInsertRowid);
  }

  listAudit(options: { planId?: string; limit?: number } = {}): AuditRecord[] {
    const limit = Math.max(1, Math.min(options.limit ?? 1000, 10_000));
    const rows =
      options.planId === undefined
        ? this.db.prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT ?').all(limit)
        : this.db
            .prepare('SELECT * FROM audit_log WHERE plan_id = ? ORDER BY id DESC LIMIT ?')
            .all(options.planId, limit);
    return rows.map((r) => ({
      id: asNumber(r.id),
      ts: asNumber(r.ts),
      planId: asString(r.plan_id),
      itemId: asString(r.item_id),
      argvJson: asString(r.argv_json),
      result: asString(r.result),
    }));
  }

  gcOrphans(scan: ScanCompletion): GcResult {
    const none: GcResult = {
      ran: false,
      worktreesRemoved: 0,
      dockerRemoved: 0,
      summariesRemoved: 0,
    };
    if (!scan.complete || scan.cancelled) return none;

    return this.transaction(() => {
      const keepWorktrees = new Set(scan.worktreeItemIds);
      let worktreesRemoved = 0;
      const delWt = this.db.prepare('DELETE FROM worktree_scan WHERE item_id = ?');
      for (const r of this.db.prepare('SELECT item_id FROM worktree_scan').all()) {
        const id = asString(r.item_id);
        if (!keepWorktrees.has(id)) {
          delWt.run(id);
          worktreesRemoved += 1;
        }
      }

      let dockerRemoved = 0;
      if (scan.dockerKeys) {
        const keepDocker = new Set(scan.dockerKeys.map((k) => `${k.kind}\u0000${k.id}`));
        const delDk = this.db.prepare('DELETE FROM docker_item WHERE kind = ? AND id = ?');
        for (const r of this.db.prepare('SELECT kind, id FROM docker_item').all()) {
          const kind = asString(r.kind);
          const id = asString(r.id);
          if (!keepDocker.has(`${kind}\u0000${id}`)) {
            delDk.run(kind, id);
            dockerRemoved += 1;
          }
        }
      }

      // Summaries belong to worktree ids or Docker item ids; with Docker skipped we cannot tell
      // which Docker-owned summaries are orphans, so summaries are only collected on a full scan.
      let summariesRemoved = 0;
      if (scan.dockerKeys) {
        const keepSummaryIds = new Set<string>(scan.worktreeItemIds);
        const summaryRows = this.db.prepare('SELECT DISTINCT item_id FROM summary').all();
        const delSum = this.db.prepare('DELETE FROM summary WHERE item_id = ?');
        const liveDockerIds = new Set(scan.dockerKeys.map((k) => k.id));
        for (const r of summaryRows) {
          const id = asString(r.item_id);
          if (!keepSummaryIds.has(id) && !isLiveDockerItemId(id, liveDockerIds)) {
            const res = delSum.run(id);
            summariesRemoved += Number(res.changes);
          }
        }
      }
      return { ran: true, worktreesRemoved, dockerRemoved, summariesRemoved };
    });
  }

  journalMode(): string {
    const r = this.db.prepare('PRAGMA journal_mode').get();
    return r ? asString(r.journal_mode) : '';
  }

  close(): void {
    this.db.close();
  }
}

/** Docker ItemIds end with the Docker id (dk:<kind>:<id>); a summary is live if that id was scanned. */
function isLiveDockerItemId(itemId: string, liveDockerIds: ReadonlySet<string>): boolean {
  if (!itemId.startsWith('dk:')) return false;
  const tail = itemId.slice(itemId.lastIndexOf(':') + 1);
  return liveDockerIds.has(tail);
}
