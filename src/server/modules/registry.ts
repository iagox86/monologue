import type { FastifyInstance } from 'fastify';
import type { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import { config } from '../config.ts';
import { freeform } from './freeform.ts';
import { french } from './french/index.ts';
import { frenchimprov } from './frenchimprov.ts';
import { frenchquiz } from './frenchquiz.ts';
import { improv } from './improv.ts';
import { memdeck } from './memdeck.ts';
import type { ServerModule } from './types.ts';

// Adding a module = write it, then list it here.
export const modules: ServerModule[] = [freeform, improv, memdeck, french, frenchimprov, frenchquiz];
export const moduleIds = modules.map((m) => m.id);
export const getModule = (id: string) => modules.find((m) => m.id === id);

const ID_RE = /^[a-z][a-z0-9]*$/;

function ensureModuleSchema(db: DatabaseSync, m: ServerModule) {
  if (!m.createSchema) return;
  const key = `module_schema:${m.id}`;
  const have = (db.prepare('SELECT value FROM core_meta WHERE key = ?').get(key) as { value: string } | undefined)?.value;
  const want = String(m.schemaVersion ?? 1);
  if (have === want) return;
  if (have !== undefined && m.migrate) {
    m.migrate(db, Number(have)); // keeps the module's data
  } else if (have !== undefined) {
    if (!config.allowReset) {
      throw new Error(`Module "${m.id}" schema ${have} != ${want}. Pre-1.0 there are no migrations; set MONOLOGUE_ALLOW_RESET=1 to recreate its tables.`);
    }
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE ? ESCAPE '\\'")
      .all(`mod\\_${m.id}\\_%`) as { name: string }[];
    for (const t of tables) db.exec(`DROP TABLE "${t.name}"`);
  }
  if (have === undefined) m.createSchema(db);
  db.prepare('INSERT INTO core_meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(key, want);
}

/** Create/upgrade every module's tables in one user's database. */
export function ensureModuleSchemas(db: DatabaseSync) {
  for (const m of modules) ensureModuleSchema(db, m);
}

/** `db` is the per-user facade (see users.ts), so routes act on the requesting user's data. */
export function setupModules(app: FastifyInstance, db: DatabaseSync, replan: (moduleId: string) => void) {
  for (const m of modules) {
    if (!ID_RE.test(m.id)) throw new Error(`bad module id: ${m.id}`);
    if (m.offline && !m.planLesson) throw new Error(`offline module ${m.id} needs planLesson`);
    if (m.routes) {
      void app.register(async (sub) => m.routes!(sub, { db, replan: () => replan(m.id) }), { prefix: `/api/m/${m.id}` });
    }
  }
}

/** Where a module may keep files (e.g. imported books). */
export function moduleDataDir(id: string): string {
  const dir = `${config.dataDir}/${id}`;
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
