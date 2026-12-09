import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CACHE_TTL_MS } from '@shared/contracts/policy';
import {
  openCacheStore,
  type CacheStore,
  type DockerItemRow,
  type WorktreeScanRow,
} from '../cache-store';
import { isFresh } from '../freshness';
import { getUserVersion, MIGRATIONS, runMigrations, type Migration } from '../migrations';

const HOUR = 60 * 60 * 1000;
const T0 = Date.UTC(2026, 11, 9, 12, 0, 0);

let tmp: string;
let userData: string;
let clockNow: number;
const opened: CacheStore[] = [];

function open(dir = userData): CacheStore {
  const store = openCacheStore({ userDataDir: dir, now: () => clockNow });
  opened.push(store);
  return store;
}

function wt(itemId: string, scannedAt: number): WorktreeScanRow {
  return {
    itemId,
    path: itemId.slice(3),
    repoCommonDir: '/repo/.git',
    headSha: 'a'.repeat(40),
    branch: 'main',
    flagsJson: '{}',
    sizeBytes: 1024,
    breakdownJson: '[]',
    lastModified: scannedAt - 1000,
    scannedAt,
  };
}

function dk(kind: string, id: string, scannedAt: number): DockerItemRow {
  return { kind, id, name: id, sizeBytes: 5, metaJson: '{}', verdict: 'review', scannedAt };
}

function mode(p: string): number {
  return fs.statSync(p).mode & 0o777;
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cdu-cache-'));
  userData = path.join(tmp, 'userData');
  clockNow = T0;
});

afterEach(() => {
  while (opened.length) {
    try {
      opened.pop()?.close();
    } catch {
      // already closed by the test
    }
  }
  vi.restoreAllMocks();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('isFresh', () => {
  it('is fresh below 24 h and stale at or above', () => {
    expect(isFresh(T0, T0 + 23 * HOUR)).toBe(true);
    expect(isFresh(T0, T0 + CACHE_TTL_MS - 1)).toBe(true);
    expect(isFresh(T0, T0 + CACHE_TTL_MS)).toBe(false);
    expect(isFresh(T0, T0 + 25 * HOUR)).toBe(false);
  });

  it('treats a future-dated row as stale', () => {
    expect(isFresh(T0 + HOUR, T0)).toBe(false);
  });
});

describe('freshness through the store (fake clock)', () => {
  it('reuses rows at 23 h and treats them as stale at 25 h', () => {
    const store = open();
    store.putWorktreeScan(wt('wt:/a', T0));
    store.putDockerItem(dk('image', 'abc', T0));

    clockNow = T0 + 23 * HOUR;
    expect(store.getWorktreeScan('wt:/a')?.itemId).toBe('wt:/a');
    expect(store.listWorktreeScans()).toHaveLength(1);
    expect(store.getDockerItem('image', 'abc')).toBeDefined();
    expect(store.listDockerItems()).toHaveLength(1);

    clockNow = T0 + 25 * HOUR;
    expect(store.getWorktreeScan('wt:/a')).toBeUndefined();
    expect(store.listWorktreeScans()).toHaveLength(0);
    expect(store.getDockerItem('image', 'abc')).toBeUndefined();
    expect(store.listDockerItems()).toHaveLength(0);
  });
});

describe('file permissions and journal mode', () => {
  it('creates userData 0700 and db, -wal, -shm 0600 in WAL mode', () => {
    const store = open();
    store.putWorktreeScan(wt('wt:/a', T0));
    const db = path.join(userData, 'cdu.db');
    expect(mode(userData)).toBe(0o700);
    expect(mode(db)).toBe(0o600);
    expect(mode(`${db}-wal`)).toBe(0o600);
    expect(mode(`${db}-shm`)).toBe(0o600);
    expect(store.journalMode()).toBe('wal');
    expect(store.needsRescan).toBe(false);
  });

  it('tightens a pre-existing loose directory and db file', () => {
    fs.mkdirSync(userData, { mode: 0o755 });
    fs.chmodSync(userData, 0o755);
    const db = path.join(userData, 'cdu.db');
    fs.writeFileSync(db, '', { mode: 0o644 });
    fs.chmodSync(db, 0o644);
    open();
    expect(mode(userData)).toBe(0o700);
    expect(mode(db)).toBe(0o600);
  });

  it('persists data across reopen', () => {
    const first = open();
    first.setSetting('staleDays', '30');
    first.close();
    expect(open().getSetting('staleDays')).toBe('30');
  });
});

describe('corrupt database quarantine', () => {
  it('renames garbage to cdu.db.corrupt-*, recreates, flags needsRescan, never deletes', () => {
    fs.mkdirSync(userData, { recursive: true });
    const db = path.join(userData, 'cdu.db');
    fs.writeFileSync(db, 'this is definitely not a sqlite database '.repeat(200));

    const spies = [
      vi.spyOn(fs, 'rmSync'),
      vi.spyOn(fs, 'unlinkSync'),
      vi.spyOn(fs, 'rm'),
      vi.spyOn(fs, 'unlink'),
      vi.spyOn(fs.promises, 'rm'),
      vi.spyOn(fs.promises, 'unlink'),
      vi.spyOn(fs, 'rmdirSync'),
    ];
    const renameSpy = vi.spyOn(fs, 'renameSync');

    const store = open();

    expect(store.needsRescan).toBe(true);
    const quarantined = fs.readdirSync(userData).filter((n) => n.startsWith('cdu.db.corrupt-'));
    expect(quarantined).toHaveLength(1);
    expect(fs.readFileSync(path.join(userData, quarantined[0] as string), 'utf8')).toContain(
      'definitely not a sqlite database',
    );
    expect(renameSpy).toHaveBeenCalled();
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();

    // Fresh database is usable, migrated and private.
    expect(mode(db)).toBe(0o600);
    store.putWorktreeScan(wt('wt:/a', T0));
    expect(store.getWorktreeScan('wt:/a')).toBeDefined();

    store.markRescanned();
    expect(store.needsRescan).toBe(false);
  });

  it('quarantines the stale -wal sidecar together with the db', () => {
    fs.mkdirSync(userData, { recursive: true });
    const db = path.join(userData, 'cdu.db');
    fs.writeFileSync(db, 'garbage'.repeat(500));
    fs.writeFileSync(`${db}-wal`, 'stale wal');
    const store = open();
    expect(store.needsRescan).toBe(true);
    const names = fs.readdirSync(userData);
    expect(names.some((n) => /^cdu\.db\.corrupt-.*-wal$/.test(n))).toBe(true);
    expect(fs.readFileSync(`${db}-wal`, 'utf8')).not.toBe('stale wal');
  });

  it('quarantines a database written by a newer schema instead of using it', () => {
    fs.mkdirSync(userData, { recursive: true });
    const db = path.join(userData, 'cdu.db');
    const raw = new DatabaseSync(db);
    raw.exec('PRAGMA user_version = 99');
    raw.close();
    const store = open();
    expect(store.needsRescan).toBe(true);
    expect(fs.readdirSync(userData).some((n) => n.startsWith('cdu.db.corrupt-'))).toBe(true);
  });

  it('does not touch a healthy database', () => {
    open().close();
    const store = open();
    expect(store.needsRescan).toBe(false);
    expect(fs.readdirSync(userData).some((n) => n.includes('corrupt'))).toBe(false);
  });
});

describe('transactional migrations', () => {
  const create =
    (table: string): Migration['up'] =>
    (db) => {
      db.exec(`CREATE TABLE ${table} (x INTEGER)`);
    };

  it('applies the real schema and sets user_version', () => {
    const db = new DatabaseSync(':memory:');
    runMigrations(db);
    expect(getUserVersion(db)).toBe(MIGRATIONS[MIGRATIONS.length - 1]?.version);
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all()
      .map((r) => r.name);
    expect(tables).toEqual(
      expect.arrayContaining(['worktree_scan', 'summary', 'docker_item', 'settings', 'audit_log']),
    );
    db.close();
  });

  it('is idempotent on an up-to-date database', () => {
    const db = new DatabaseSync(':memory:');
    runMigrations(db);
    expect(() => runMigrations(db)).not.toThrow();
    db.close();
  });

  it('a migration that throws midway leaves user_version and schema unchanged', () => {
    const db = new DatabaseSync(':memory:');
    const migrations: Migration[] = [
      { version: 1, up: create('t1') },
      {
        version: 2,
        up: (d) => {
          d.exec('CREATE TABLE t2 (x INTEGER)');
          throw new Error('boom');
        },
      },
    ];
    expect(() => runMigrations(db, migrations)).toThrow('boom');
    expect(getUserVersion(db)).toBe(0);
    const names = db.prepare("SELECT name FROM sqlite_master WHERE name IN ('t1', 't2')").all();
    expect(names).toHaveLength(0);
    db.close();
  });

  it('keeps an already-applied version when a later migration fails', () => {
    const db = new DatabaseSync(':memory:');
    runMigrations(db, [{ version: 1, up: create('t1') }]);
    expect(() =>
      runMigrations(db, [
        { version: 1, up: create('t1') },
        {
          version: 2,
          up: (d) => {
            d.exec('CREATE TABLE t2 (x INTEGER)');
            throw new Error('late');
          },
        },
      ]),
    ).toThrow('late');
    expect(getUserVersion(db)).toBe(1);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 't2'").all()).toHaveLength(0);
    db.close();
  });
});

describe('summaries', () => {
  it('returns a summary regardless of age while the fingerprint matches', () => {
    const store = open();
    store.putSummary({
      itemId: 'wt:/a',
      fingerprint: 'sha1',
      oneLine: 'old branch',
      full: 'details',
      generatedAt: T0,
    });
    clockNow = T0 + 400 * 24 * HOUR;
    expect(store.getSummary('wt:/a', 'sha1')?.oneLine).toBe('old branch');
    expect(store.getSummary('wt:/a', 'sha2')).toBeUndefined();
  });

  it('keeps one row per (item_id, fingerprint)', () => {
    const store = open();
    const base = { itemId: 'wt:/a', full: 'f', generatedAt: T0 };
    store.putSummary({ ...base, fingerprint: 'sha1', oneLine: 'one' });
    store.putSummary({ ...base, fingerprint: 'sha2', oneLine: 'two' });
    expect(store.getSummary('wt:/a', 'sha1')?.oneLine).toBe('one');
    expect(store.getSummary('wt:/a', 'sha2')?.oneLine).toBe('two');
  });
});

describe('audit_log is append-only', () => {
  it('exposes append and list only', () => {
    const store = open();
    const id = store.appendAudit({
      ts: T0,
      planId: 'p1',
      itemId: 'wt:/a',
      argvJson: '["git","worktree","remove"]',
      result: 'removed',
    });
    store.appendAudit({
      ts: T0 + 1,
      planId: 'p2',
      itemId: 'wt:/b',
      argvJson: '[]',
      result: 'failed',
    });
    expect(id).toBeGreaterThan(0);
    expect(store.listAudit()).toHaveLength(2);
    expect(store.listAudit({ planId: 'p1' })[0]?.result).toBe('removed');

    const names = Object.getOwnPropertyNames(Object.getPrototypeOf(store)).concat(
      Object.keys(store),
    );
    const auditApi = names.filter((n) => /audit/i.test(n));
    expect(auditApi.sort()).toEqual(['appendAudit', 'listAudit']);
    expect(names.filter((n) => /^(update|delete|remove|clear|purge)Audit/i.test(n))).toEqual([]);
  });

  it('rejects raw UPDATE and DELETE at the SQL layer', () => {
    const dbPath = path.join(userData, 'cdu.db');
    const store = open();
    store.appendAudit({ ts: T0, planId: 'p', itemId: 'wt:/a', argvJson: '[]', result: 'removed' });
    const raw = new DatabaseSync(dbPath);
    expect(() => raw.exec("UPDATE audit_log SET result = 'x'")).toThrow(/append-only/);
    expect(() => raw.exec('DELETE FROM audit_log')).toThrow(/append-only/);
    raw.close();
    expect(store.listAudit()).toHaveLength(1);
  });
});

describe('orphan GC', () => {
  function seed(store: CacheStore): void {
    store.putWorktreeScan(wt('wt:/keep', T0));
    store.putWorktreeScan(wt('wt:/gone', T0));
    store.putDockerItem(dk('image', 'keep', T0));
    store.putDockerItem(dk('image', 'gone', T0));
    const s = { fingerprint: 'f', oneLine: 'o', full: 'f', generatedAt: T0 };
    store.putSummary({ ...s, itemId: 'wt:/keep' });
    store.putSummary({ ...s, itemId: 'wt:/gone' });
    store.putSummary({ ...s, itemId: 'dk:image:keep' });
    store.putSummary({ ...s, itemId: 'dk:image:gone' });
  }

  it('removes rows absent from the given scan', () => {
    const store = open();
    seed(store);
    const res = store.gcOrphans({
      complete: true,
      cancelled: false,
      worktreeItemIds: ['wt:/keep'],
      dockerKeys: [{ kind: 'image', id: 'keep' }],
    });
    expect(res).toEqual({ ran: true, worktreesRemoved: 1, dockerRemoved: 1, summariesRemoved: 2 });
    expect(store.getWorktreeScan('wt:/keep')).toBeDefined();
    expect(store.getWorktreeScan('wt:/gone')).toBeUndefined();
    expect(store.getDockerItem('image', 'keep')).toBeDefined();
    expect(store.getDockerItem('image', 'gone')).toBeUndefined();
    expect(store.getSummary('wt:/keep', 'f')).toBeDefined();
    expect(store.getSummary('wt:/gone', 'f')).toBeUndefined();
    expect(store.getSummary('dk:image:keep', 'f')).toBeDefined();
    expect(store.getSummary('dk:image:gone', 'f')).toBeUndefined();
  });

  it('does nothing after an incomplete or cancelled scan', () => {
    const store = open();
    seed(store);
    for (const flags of [
      { complete: false, cancelled: false },
      { complete: true, cancelled: true },
    ]) {
      const res = store.gcOrphans({ ...flags, worktreeItemIds: [], dockerKeys: [] });
      expect(res.ran).toBe(false);
    }
    expect(store.listWorktreeScans()).toHaveLength(2);
    expect(store.listDockerItems()).toHaveLength(2);
  });

  it('keeps Docker rows and summaries when Docker was not scanned', () => {
    const store = open();
    seed(store);
    const res = store.gcOrphans({
      complete: true,
      cancelled: false,
      worktreeItemIds: ['wt:/keep'],
    });
    expect(res).toEqual({ ran: true, worktreesRemoved: 1, dockerRemoved: 0, summariesRemoved: 0 });
    expect(store.listDockerItems()).toHaveLength(2);
  });

  it('invalidates specific rows', () => {
    const store = open();
    seed(store);
    store.invalidateWorktreeScans(['wt:/gone']);
    store.invalidateDockerItems([{ kind: 'image', id: 'gone' }]);
    expect(store.listWorktreeScans().map((r) => r.itemId)).toEqual(['wt:/keep']);
    expect(store.listDockerItems().map((r) => r.id)).toEqual(['keep']);
  });
});

describe('no file deletion in the cache module', () => {
  it('sources contain no rm, rmSync, unlink or rmdir calls', () => {
    const dir = path.resolve(__dirname, '..');
    for (const name of ['cache-store.ts', 'migrations.ts', 'freshness.ts']) {
      const src = fs.readFileSync(path.join(dir, name), 'utf8');
      expect(src, name).not.toMatch(/\b(rm|rmSync|unlink|unlinkSync|rmdir|rmdirSync)\s*\(/);
    }
  });
});

describe('probe:sqlite script', () => {
  const script = path.resolve(__dirname, '../../../../scripts/probe-sqlite.mjs');

  for (const sim of ['node-version', 'import']) {
    it(`exits non-zero when the driver cannot load (simulated ${sim})`, () => {
      const run = spawnSync(process.execPath, [script], {
        encoding: 'utf8',
        env: { ...process.env, CDU_PROBE_SIMULATE_FAIL: sim },
      });
      expect(run.status).toBe(1);
      expect(run.stderr).toContain('probe:sqlite FAIL');
      expect(run.stderr).toContain('better-sqlite3');
    });
  }
});
