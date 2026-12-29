import type { FastifyInstance } from 'fastify';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { config } from './config.ts';
import { getSettings } from './settings.ts';
import { getModule, moduleIds, modules } from './modules/registry.ts';
import YAML from 'yaml';
import { loadPlansFile, parsePlans, resolveSteps, type PlansFile, type Step } from './plans.ts';
import { addDays, logicalDay } from '../shared/day.ts';
import { currentUser, forEachUser, runAs } from './users.ts';
import { pickModule } from '../shared/schedule.ts';
import type { ServerModule } from './modules/types.ts';
import type { LessonPayload, PlanDay, PlanItem, PlanResponse } from '../shared/types.ts';

let appRef: FastifyInstance | undefined;

/** Days planned ahead, including today. */
export const PLAN_DAYS = 3;

export const plansPath = () => config.plansFile ?? path.join(config.dataDir, 'plans.yaml');

export const serverToday = (db: DatabaseSync, now = Date.now()) =>
  logicalDay(now, getSettings(db).dayStartHour, config.tz);

/** A plan this user built in the app (stored as YAML in their own database). */
function userPlans(db: DatabaseSync): { plans?: PlansFile; error?: string } | undefined {
  const row = db.prepare("SELECT value FROM core_meta WHERE key = 'plans_yaml'").get() as { value: string } | undefined;
  return row ? parsePlans(row.value, moduleIds) : undefined;
}

/** The user's own plan, else the plans file (if present and valid), else the simple settings, decide the day's lessons. */
function stepsFor(db: DatabaseSync, day: string): { steps: Step[]; source: 'user' | 'file' | 'settings'; error?: string } {
  const mine = userPlans(db);
  if (mine?.plans) return { steps: resolveSteps(mine.plans, day), source: 'user' };
  const file = loadPlansFile(plansPath(), moduleIds);
  if (file?.plans) return { steps: resolveSteps(file.plans, day), source: 'file' };
  const s = getSettings(db);
  const m = pickModule(day, s.scheduleMode, s.enabledModules, s.singleModule);
  return { steps: m ? [{ module: m }] : [], source: 'settings', error: file?.error };
}

async function generate(db: DatabaseSync, day: string, moduleId: string, now: number, minutes?: number): Promise<LessonPayload | null> {
  const m = getModule(moduleId);
  if (!m || !m.offline) return null;
  return await m.planLesson!({
    db, day, now, minutes, settings: getSettings(db),
    replan: () => appRef && scheduleReplan(db, appRef, false, moduleId),
  });
}

/** A ready-made lesson for `m` (kept in core_meta while its stamp still matches), built in the background by prebuild(). */
async function readyLesson(db: DatabaseSync, day: string, m: ServerModule, now: number, minutes?: number): Promise<LessonPayload | null> {
  const key = `lesson:${m.id}:${minutes ?? 'default'}`;
  const before = m.lessonStamp?.(db) ?? null;
  if (before) {
    const row = db.prepare('SELECT value FROM core_meta WHERE key = ?').get(key) as { value: string } | undefined;
    if (row) {
      const c = JSON.parse(row.value) as { stamp: string; lesson: LessonPayload };
      if (c.stamp === before) return c.lesson;
    }
  }
  const lesson = await generate(db, day, m.id, now, minutes);
  const after = m.lessonStamp?.(db) ?? null;
  if (lesson && after && after === before) {
    db.prepare('INSERT INTO core_meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value')
      .run(key, JSON.stringify({ stamp: after, lesson }));
  }
  return lesson;
}

/** Keep on-demand lessons ready so that picking a module by hand doesn't wait for translations. */
const building = new Set<string>();
async function prebuild(db: DatabaseSync) {
  const id = currentUser().id;
  if (building.has(id)) return;
  building.add(id);
  try {
    await prebuildAll(db);
  } finally {
    building.delete(id);
  }
}
async function prebuildAll(db: DatabaseSync) {
  const today = serverToday(db);
  for (const m of modules) {
    if (!m.offline || !m.lessonStamp) continue;
    const row = db.prepare('SELECT minutes FROM core_plan WHERE day = ? AND module = ?').get(today, m.id) as { minutes: number | null } | undefined;
    try {
      await readyLesson(db, today, m, Date.now(), row?.minutes ?? undefined);
    } catch (e) {
      console.error(`prebuild failed for ${m.id}:`, e);
    }
  }
}

interface PlanRow { day: string; pos: number; module: string; minutes: number | null; lesson: string | null; generated_at: number }

// Runs are serialized: generation can take minutes (French waits for translations) and must not overlap.
const chains = new Map<string, Promise<void>>(); // per user: one user's slow lesson must not hold up the others

/**
 * Make sure today..today+PLAN_DAYS-1 each have their lessons planned. A day is kept as is unless its steps changed
 * (plans file or settings edited), `regenerateFuture` (new feedback arrived: days after today are rebuilt) or
 * `rebuildModule` (that module's lessons are rebuilt, including today's). Today's lesson otherwise never changes
 * under the user.
 */
export function ensurePlans(db: DatabaseSync, opts: { regenerateFuture?: boolean; rebuildModule?: string } = {}): Promise<void> {
  const id = currentUser().id;
  const run = (chains.get(id) ?? Promise.resolve()).then(() => doEnsure(db, opts));
  chains.set(id, run.catch(() => {}));
  return run;
}

async function doEnsure(db: DatabaseSync, opts: { regenerateFuture?: boolean; rebuildModule?: string }) {
  const now = Date.now();
  const today = serverToday(db, now);
  const getRows = db.prepare('SELECT day, pos, module, minutes FROM core_plan WHERE day = ? ORDER BY pos');
  const del = db.prepare('DELETE FROM core_plan WHERE day = ?');
  const put = db.prepare('INSERT INTO core_plan (day, pos, module, minutes, lesson, generated_at) VALUES (?,?,?,?,?,?)');

  for (let i = 0; i < PLAN_DAYS; i++) {
    const day = addDays(today, i);
    const steps = stepsFor(db, day).steps.filter((s) => getModule(s.module));
    const have = getRows.all(day) as unknown as PlanRow[];
    const same = have.length === steps.length && have.every((h, k) => h.module === steps[k].module && (h.minutes ?? undefined) === steps[k].minutes);
    const keep = same && !(opts.regenerateFuture && i > 0) && !steps.some((s) => s.module === opts.rebuildModule);
    if (keep) continue;
    try {
      const lessons: (LessonPayload | null)[] = [];
      for (const s of steps) lessons.push(await generate(db, day, s.module, now, s.minutes));
      db.exec('BEGIN');
      try {
        del.run(day);
        steps.forEach((s, pos) => put.run(day, pos, s.module, s.minutes ?? null, lessons[pos] ? JSON.stringify(lessons[pos]) : null, now));
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    } catch (e) {
      console.error(`plan generation failed for ${day}:`, e);
    }
  }
  db.prepare('DELETE FROM core_plan WHERE day < ?').run(addDays(today, -7));
  void prebuild(db); // in the background: it can wait on translations for minutes
}

export function getPlan(db: DatabaseSync): PlanResponse {
  const today = serverToday(db);
  const rows = db
    .prepare('SELECT day, pos, module, minutes, lesson, generated_at FROM core_plan WHERE day >= ? ORDER BY day, pos')
    .all(today) as unknown as PlanRow[];
  const byDay = new Map<string, PlanItem[]>();
  for (const r of rows) {
    const items = byDay.get(r.day) ?? [];
    items.push({ module: r.module, minutes: r.minutes ?? undefined, lesson: r.lesson ? (JSON.parse(r.lesson) as LessonPayload) : null });
    byDay.set(r.day, items);
  }
  const days: PlanDay[] = [...byDay].map(([day, items]) => ({ day, items }));
  const { source, error } = stepsFor(db, today);
  const version = rows.length ? `${rows.length}.${Math.max(...rows.map((r) => r.generated_at))}` : '0';
  return { version: `${source}.${version}`, days, source, error };
}

interface Pending { timer?: NodeJS.Timeout; regen: boolean; rebuild: Set<string> }
const pending = new Map<string, Pending>();
/** Debounced, per user: rebuild future days soon after new feedback or settings arrive. */
export function scheduleReplan(db: DatabaseSync, app: FastifyInstance, regenerateFuture: boolean, rebuildModule?: string) {
  const user = currentUser();
  let p = pending.get(user.id);
  if (!p) pending.set(user.id, (p = { regen: false, rebuild: new Set() }));
  if (rebuildModule) p.rebuild.add(rebuildModule);
  clearTimeout(p.timer);
  p.regen ||= regenerateFuture; // don't let a settings edit cancel a pending feedback replan
  const st = p;
  p.timer = setTimeout(() => {
    const regen = st.regen;
    st.regen = false;
    const rebuild = [...st.rebuild];
    st.rebuild.clear();
    runAs(user, async () => {
      await ensurePlans(db, { regenerateFuture: regen });
      for (const m of rebuild) await ensurePlans(db, { rebuildModule: m });
    }).catch((e) => app.log.error({ err: e, user: user.id }, 'replan failed'));
  }, 3000);
  p.timer.unref();
}

export function startPlanner(db: DatabaseSync, app: FastifyInstance) {
  appRef = app;
  const run = () => forEachUser(() => ensurePlans(db));
  void run();
  // Cheap when nothing changed; picks up the day rolling over and edits to the plans file.
  setInterval(run, 60_000).unref();
  app.get('/api/plan', async () => {
    // A user seen for the first time has no plan yet; build it now rather than at the next minute tick.
    if (!db.prepare('SELECT 1 FROM core_plan WHERE day = ?').get(serverToday(db))) await ensurePlans(db);
    return getPlan(db);
  });
  // The plan editor in Settings: read the effective plan, save a personal one, or go back to the file/settings.
  app.get('/api/plans/edit', async () => {
    const mine = userPlans(db);
    const file = loadPlansFile(plansPath(), moduleIds);
    const { source, error } = stepsFor(db, serverToday(db));
    return {
      source, error: mine?.error ?? error,
      // Starting point when there's no plan yet: what the simple Settings schedule does now.
      plans: (mine?.plans ?? file?.plans ?? (() => {
        const st = getSettings(db);
        return { default: [st.scheduleMode === 'single' ? { module: st.singleModule } : { pick: st.scheduleMode, from: st.enabledModules }], weekdays: {} };
      })()) as PlansFile,
      modules: modules.map((m) => ({ id: m.id, name: m.name })),
    };
  });
  app.put('/api/plans/edit', async (req, reply) => {
    const body = (req.body as { plans?: unknown } | undefined)?.plans;
    const text = YAML.stringify(body);
    const r = parsePlans(text, moduleIds);
    if (!r.plans) return reply.code(400).send({ error: r.error ?? 'invalid plan' });
    db.prepare("INSERT INTO core_meta (key, value) VALUES ('plans_yaml', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(text);
    await ensurePlans(db);
    return { ok: true };
  });
  app.delete('/api/plans/edit', async () => {
    db.prepare("DELETE FROM core_meta WHERE key = 'plans_yaml'").run();
    await ensurePlans(db);
    return { ok: true };
  });
  // An extra, on-demand lesson for any offline module (e.g. the user picks one by hand).
  app.get('/api/lessons/:module', async (req, reply) => {
    const m = getModule((req.params as { module: string }).module);
    if (!m?.offline) return reply.code(404).send({ error: 'no such lesson module' });
    const today = serverToday(db);
    const row = db.prepare('SELECT minutes FROM core_plan WHERE day = ? AND module = ?').get(today, m.id) as { minutes: number | null } | undefined;
    return await readyLesson(db, today, m, Date.now(), row?.minutes ?? undefined);
  });
}
