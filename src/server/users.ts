import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { config } from './config.ts';
import { openDb } from './db.ts';
import { ensureModuleSchemas } from './modules/registry.ts';

export interface User {
  id: string;
  name: string;
  dbPath: string;
}

const usersDir = () => path.join(config.dataDir, 'users');

/**
 * Header value -> directory name. Lowercased; anything outside [a-z0-9_-] (including "." and "~") becomes
 * ~<hex of its utf-8 bytes>, so the result is always a safe, collision-free single path segment.
 */
export function userId(raw: string): string {
  return [...Buffer.from(raw.trim().toLowerCase())]
    .map((b) => {
      const c = String.fromCharCode(b);
      return /[a-z0-9_-]/.test(c) ? c : `~${b.toString(16).padStart(2, '0')}`;
    })
    .join('');
}

const DEV_USER: User = { id: 'default', name: 'default', dbPath: config.dbPath };

/**
 * Identity comes from a header the reverse proxy sets (Authentik: X-authentik-username). The app trusts it:
 * the proxy must overwrite it on every request. A user is created the first time they appear.
 * In dev mode there is just the one default user and no header is needed.
 */
export function resolveUser(headers: Record<string, string | string[] | undefined>): { user?: User; status: number; error?: string } {
  if (config.dev) return { user: DEV_USER, status: 200 };
  const h = headers[config.userHeader];
  const raw = (Array.isArray(h) ? h[0] : h)?.trim();
  if (!raw) return { status: 401, error: `missing ${config.userHeader} header` };
  if (raw.length > 100) return { status: 400, error: 'user name too long' };
  const id = userId(raw);
  return { user: { id, name: raw, dbPath: path.join(usersDir(), id, 'monologue.db') }, status: 200 };
}

// One database per user, opened on first use; opening one also brings its module tables up to date.
const dbs = new Map<string, { user: User; db: DatabaseSync }>();
export function userDb(u: User): DatabaseSync {
  let e = dbs.get(u.id);
  if (!e) {
    const d = openDb(u.dbPath);
    ensureModuleSchemas(d);
    dbs.set(u.id, (e = { user: u, db: d }));
  }
  return e.db;
}

/** Open the users that already exist on disk, so reminders and planning cover them before they next visit. */
export function openKnownUsers() {
  if (config.dev) return void userDb(DEV_USER);
  if (!fs.existsSync(usersDir())) return;
  for (const id of fs.readdirSync(usersDir())) {
    const dbPath = path.join(usersDir(), id, 'monologue.db');
    if (fs.existsSync(dbPath)) userDb({ id, name: id, dbPath });
  }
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
  for (const { user: u } of [...dbs.values()]) {
    try {
      await als.run(u, () => fn(u));
    } catch (e) {
      console.error(`job failed for user ${u.id}:`, e);
    }
  }
}

export function closeAll() {
  for (const e of dbs.values()) e.db.close();
  dbs.clear();
}
