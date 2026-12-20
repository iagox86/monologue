import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { parse } from 'yaml';
import { config } from './config.ts';
import { openDb } from './db.ts';
import { ensureModuleSchemas } from './modules/registry.ts';

export interface User {
  id: string;
  name: string;
  dbPath: string;
}

const ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export const usersPath = () => config.usersFile ?? path.join(config.dataDir, 'users.yaml');

/**
 * users.yaml:
 *   header: x-remote-user        # optional; default from MONOLOGUE_USER_HEADER
 *   users:
 *     ron: { name: Ron }         # key = the value your proxy sends in the header (case-insensitive)
 *     anna: {}
 *     bob: { db: /data/old.db }  # optional: use an existing database file
 * `users` may also be a plain list: [ron, anna].
 */
export function parseUsers(text: string, baseDir: string): { header: string; users: User[] } {
  const doc = parse(text) as { header?: unknown; users?: unknown } | null;
  if (!doc || typeof doc !== 'object') throw new Error('users file must be a mapping');
  const header = doc.header === undefined ? config.userHeader : String(doc.header).toLowerCase();
  const raw = doc.users;
  const entries: [string, Record<string, unknown>][] = Array.isArray(raw)
    ? raw.map((k) => [String(k), {}])
    : raw && typeof raw === 'object'
      ? Object.entries(raw).map(([k, v]) => [k, (v && typeof v === 'object' ? v : {}) as Record<string, unknown>])
      : [];
  if (!entries.length) throw new Error('users file lists no users');
  const seen = new Set<string>();
  const users = entries.map(([key, v]) => {
    const id = key.toLowerCase();
    if (!ID_RE.test(id)) throw new Error(`bad user id "${key}" (letters, digits, . _ - only)`);
    if (seen.has(id)) throw new Error(`duplicate user "${id}"`);
    seen.add(id);
    const dbPath = typeof v.db === 'string' ? path.resolve(v.db) : path.join(baseDir, 'users', id, 'monologue.db');
    return { id, name: typeof v.name === 'string' ? v.name : id, dbPath };
  });
  return { header, users };
}

interface Loaded { multi: boolean; header: string; users: Map<string, User> }
const SINGLE: Loaded = {
  multi: false,
  header: config.userHeader,
  users: new Map([['default', { id: 'default', name: '', dbPath: config.dbPath }]]),
};
let cached: { mtime: number; loaded: Loaded } | undefined;

/** Hot-reloaded by mtime. A broken edit keeps the last good list (an error at first load is fatal). */
export function loadUsers(): Loaded {
  if (config.dev) return SINGLE;
  const file = usersPath();
  let st: fs.Stats;
  try {
    st = fs.statSync(file);
  } catch {
    return SINGLE; // no file: single-user mode, header ignored
  }
  if (cached?.mtime === st.mtimeMs) return cached.loaded;
  try {
    const p = parseUsers(fs.readFileSync(file, 'utf8'), config.dataDir);
    cached = { mtime: st.mtimeMs, loaded: { multi: true, header: p.header, users: new Map(p.users.map((u) => [u.id, u])) } };
  } catch (e) {
    if (!cached) throw new Error(`${file}: ${(e as Error).message}`);
    console.error(`${file}: ${(e as Error).message} (keeping the previous user list)`);
    cached = { ...cached, mtime: st.mtimeMs };
  }
  return cached.loaded;
}

export function resolveUser(headers: Record<string, string | string[] | undefined>): { user?: User; status: number; error?: string } {
  const l = loadUsers();
  if (!l.multi) return { user: l.users.get('default')!, status: 200 };
  const h = headers[l.header];
  const v = (Array.isArray(h) ? h[0] : h)?.trim().toLowerCase();
  if (!v) return { status: 401, error: `missing ${l.header} header` };
  const user = l.users.get(v);
  return user ? { user, status: 200 } : { status: 403, error: 'unknown user' };
}

// One database per user; opening one also brings its module tables up to date.
const dbs = new Map<string, DatabaseSync>();
export function userDb(u: User): DatabaseSync {
  let d = dbs.get(u.id);
  if (!d) {
    d = openDb(u.dbPath);
    ensureModuleSchemas(d);
    dbs.set(u.id, d);
  }
  return d;
}

const als = new AsyncLocalStorage<User>();
export const runAs = <T>(u: User, fn: () => T): T => als.run(u, fn);
export const currentUser = (): User => {
  const u = als.getStore();
  if (!u) throw new Error('no user in this context');
  return u;
};

/**
 * The current user's database. Code written for one database (modules, sync, planner) keeps taking a `db`;
 * hand it this and every call lands in the database of whoever the request (or background job) belongs to.
 */
export const db = {
  prepare: (sql: string) => userDb(currentUser()).prepare(sql),
  exec: (sql: string) => userDb(currentUser()).exec(sql),
  close: () => {},
} as unknown as DatabaseSync;

export async function forEachUser(fn: (u: User) => Promise<void> | void): Promise<void> {
  for (const u of loadUsers().users.values()) {
    try {
      await als.run(u, () => fn(u));
    } catch (e) {
      console.error(`job failed for user ${u.id}:`, e);
    }
  }
}

export function closeAll() {
  for (const d of dbs.values()) d.close();
  dbs.clear();
}
