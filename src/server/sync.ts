import type { FastifyInstance } from 'fastify';
import type { DatabaseSync } from 'node:sqlite';
import { config } from './config.ts';
import { currentUser } from './users.ts';
import { getSettings, updateSettings } from './settings.ts';
import { getModule } from './modules/registry.ts';
import { getPlan, scheduleReplan } from './planner.ts';
import { DAY_RE, logicalDay } from '../shared/day.ts';
import { computeStreak } from '../shared/streak.ts';
import type { SyncRequest, SyncResponse } from '../shared/types.ts';
import type { StoredEvent } from './modules/types.ts';

export function practiceTotals(db: DatabaseSync, excludeDevice?: string): Record<string, number> {
  const rows = db
    .prepare(
      `SELECT day, SUM(seconds) AS s FROM core_practice
       WHERE user_id = 1 AND device_id != ? GROUP BY day`,
    )
    .all(excludeDevice ?? '') as { day: string; s: number }[];
  return Object.fromEntries(rows.map((r) => [r.day, r.s]));
}

export function currentStreak(db: DatabaseSync, now = Date.now()) {
  const s = getSettings(db);
  return computeStreak(
    practiceTotals(db),
    s.goalMinutes * 60,
    logicalDay(now, s.dayStartHour, config.tz),
  );
}

export function registerSync(app: FastifyInstance, db: DatabaseSync) {
  app.post('/api/sync', async (req, reply) => {
    const b = req.body as Partial<SyncRequest> | undefined;
    if (!b || typeof b.deviceId !== 'string' || !b.deviceId || b.deviceId.length > 64) {
      return reply.code(400).send({ error: 'deviceId required' });
    }
    const events = Array.isArray(b.events) ? b.events : [];
    const practice = b.practice && typeof b.practice === 'object' ? b.practice : {};
    if (events.length > 2000) return reply.code(413).send({ error: 'too many events' });

    const now = Date.now();
    const insertEvent = db.prepare(
      `INSERT OR IGNORE INTO core_events (id, device_id, module, type, v, ts, feedback, payload, received_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const upsertPractice = db.prepare(
      `INSERT INTO core_practice (day, device_id, seconds) VALUES (?, ?, ?)
       ON CONFLICT (user_id, day, device_id) DO UPDATE SET seconds = MAX(seconds, excluded.seconds)`,
    );
    db.exec('BEGIN');
    try {
      for (const e of events) {
        if (typeof e?.id !== 'string' || typeof e.type !== 'string' || typeof e.ts !== 'number') continue;
        insertEvent.run(
          e.id,
          b.deviceId,
          typeof e.module === 'string' ? e.module : null,
          e.type,
          Number.isInteger(e.v) ? e.v : 1,
          Math.floor(e.ts),
          e.fb === false ? 0 : 1,
          JSON.stringify(e.payload ?? null),
          now,
        );
      }
      for (const [day, secs] of Object.entries(practice)) {
        if (!DAY_RE.test(day) || typeof secs !== 'number' || !(secs >= 0) || secs > 86_400) continue;
        upsertPractice.run(day, b.deviceId, Math.floor(secs));
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }

    // Only events the user allowed to feed learning reach modules.
    const byModule = new Map<string, StoredEvent[]>();
    for (const e of events) {
      if (e?.fb === false || typeof e?.module !== 'string' || typeof e.id !== 'string') continue;
      (byModule.get(e.module) ?? byModule.set(e.module, []).get(e.module)!).push({
        id: e.id, type: e.type, v: e.v, ts: e.ts, payload: e.payload,
      });
    }
    let learned = false;
    for (const [id, evs] of byModule) {
      const m = getModule(id);
      if (!m?.ingestEvents) continue;
      m.ingestEvents({ db, replan: () => scheduleReplan(db, app, false, id) }, evs);
      learned = true;
    }
    if (learned) scheduleReplan(db, app, true);

    const res: SyncResponse = {
      settings: getSettings(db),
      others: practiceTotals(db, b.deviceId),
      planVersion: getPlan(db).version,
      serverTime: now,
      user: config.dev ? null : currentUser().name,
    };
    return res;
  });

  app.get('/api/settings', async () => getSettings(db));
  app.put('/api/settings', async (req, reply) => {
    try {
      const out = updateSettings(db, (req.body ?? {}) as Record<string, unknown>);
      scheduleReplan(db, app, false); // schedule settings may have changed
      return out;
    } catch (e) {
      return reply.code(400).send({ error: (e as Error).message });
    }
  });

  app.get('/api/streak', async () => currentStreak(db));
}
