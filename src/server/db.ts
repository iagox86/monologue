import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.ts';

// Pre-1.0: bump this on any breaking schema change. A mismatch refuses to start
// unless MONOLOGUE_ALLOW_RESET=1, which wipes the database. From 1.0 on this is
// replaced by numbered migrations (see REQUIREMENTS.md §6).
export const SCHEMA_VERSION = 4;

// A day's plan is an ordered list of lessons (pos 0, 1, ...). Derived data: safe to drop and rebuild.
const PLAN_TABLE = `CREATE TABLE core_plan (
      day TEXT NOT NULL,
      pos INTEGER NOT NULL,
      module TEXT NOT NULL,
      minutes INTEGER,
      lesson TEXT,
      generated_at INTEGER NOT NULL,
      PRIMARY KEY (day, pos)
    );`;

/** In-place upgrades that keep user data. Anything not listed falls back to the pre-1.0 reset rule. */
const MIGRATIONS: Record<number, (db: DatabaseSync) => void> = {
  3: (db) => {
    db.exec('DROP TABLE IF EXISTS core_plan');
    db.exec(PLAN_TABLE);
  },
};

function createSchema(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE core_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE core_settings (
      user_id INTEGER NOT NULL DEFAULT 1,
      key TEXT NOT NULL,
      value TEXT NOT NULL,
      PRIMARY KEY (user_id, key)
    );
    -- Append-only client event log; de-duplicated by client-generated id.
    CREATE TABLE core_events (
      id TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL DEFAULT 1,
      device_id TEXT NOT NULL,
      module TEXT,
      type TEXT NOT NULL,
      v INTEGER NOT NULL DEFAULT 1,
      ts INTEGER NOT NULL,
      feedback INTEGER NOT NULL DEFAULT 1,
      payload TEXT NOT NULL,
      received_at INTEGER NOT NULL
    );
    CREATE INDEX core_events_module_type ON core_events (module, type, ts);
    -- Seconds practiced per logical day (YYYY-MM-DD, 3am boundary), per device.
    CREATE TABLE core_practice (
      user_id INTEGER NOT NULL DEFAULT 1,
      day TEXT NOT NULL,
      device_id TEXT NOT NULL,
      seconds INTEGER NOT NULL,
      PRIMARY KEY (user_id, day, device_id)
    );
    -- Pre-generated lessons for upcoming days. Overwritten freely.
    ${PLAN_TABLE}
    CREATE TABLE core_push (
      endpoint TEXT PRIMARY KEY,
      subscription TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
  `);
  db.prepare("INSERT INTO core_meta (key, value) VALUES ('schema_version', ?)").run(String(SCHEMA_VERSION));
}

export function openDb(dbPath: string = config.dbPath): DatabaseSync {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  fs.mkdirSync(config.dataDir, { recursive: true });

  let db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');

  const hasMeta = db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'core_meta'").get();
  if (!hasMeta) {
    createSchema(db);
    return db;
  }
  const row = db.prepare("SELECT value FROM core_meta WHERE key = 'schema_version'").get() as
    | { value: string }
    | undefined;
  let v = Number(row?.value);
  if (v === SCHEMA_VERSION) return db;
  while (v < SCHEMA_VERSION && MIGRATIONS[v]) {
    MIGRATIONS[v](db);
    v++;
    db.prepare("UPDATE core_meta SET value = ? WHERE key = 'schema_version'").run(String(v));
  }
  if (v === SCHEMA_VERSION) return db;

  if (!config.allowReset) {
    throw new Error(
      `Database schema version ${row?.value} != ${SCHEMA_VERSION}. ` +
        `Pre-1.0 there are no migrations; set MONOLOGUE_ALLOW_RESET=1 to wipe ${dbPath}.`,
    );
  }
  db.close();
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(dbPath + suffix, { force: true });
  db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  createSchema(db);
  return db;
}
