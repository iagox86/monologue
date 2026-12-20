import type { FastifyInstance } from 'fastify';
import type { DatabaseSync } from 'node:sqlite';
import * as webpush from 'web-push';
import { config } from './config.ts';
import { getSettings } from './settings.ts';
import { currentStreak } from './sync.ts';
import { forEachUser } from './users.ts';
import { localHour, logicalDay } from '../shared/day.ts';

function metaGet(db: DatabaseSync, key: string): string | undefined {
  return (db.prepare('SELECT value FROM core_meta WHERE key = ?').get(key) as { value: string } | undefined)?.value;
}
function metaSet(db: DatabaseSync, key: string, value: string) {
  db.prepare(
    'INSERT INTO core_meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value',
  ).run(key, value);
}

// Each user has their own VAPID keys (kept in their database), so subscriptions never cross users.
function vapid(db: DatabaseSync) {
  let publicKey = metaGet(db, 'vapid_public');
  let privateKey = metaGet(db, 'vapid_private');
  if (!publicKey || !privateKey) {
    const k = webpush.generateVAPIDKeys();
    ({ publicKey, privateKey } = k);
    metaSet(db, 'vapid_public', publicKey);
    metaSet(db, 'vapid_private', privateKey);
  }
  // The subject is sent to push services; keep it generic (not a real person's address).
  return { subject: config.vapidSubject, publicKey, privateKey };
}

export function setupPush(app: FastifyInstance, db: DatabaseSync) {
  app.get('/api/push/key', async () => ({ publicKey: vapid(db).publicKey }));

  app.post('/api/push/subscribe', async (req, reply) => {
    const sub = req.body as { endpoint?: unknown } | undefined;
    if (!sub || typeof sub.endpoint !== 'string') return reply.code(400).send({ error: 'bad subscription' });
    db.prepare(
      `INSERT INTO core_push (endpoint, subscription, created_at) VALUES (?, ?, ?)
       ON CONFLICT (endpoint) DO UPDATE SET subscription = excluded.subscription`,
    ).run(sub.endpoint, JSON.stringify(sub), Date.now());
    return { ok: true };
  });

  app.post('/api/push/test', async () => ({
    sent: await sendAll(db, { title: 'Monologue', body: 'Test notification', tag: 'test' }, app),
  }));

  // Check once a minute; fire at most once per logical day, per user.
  const timer = setInterval(() => void forEachUser(() => checkReminder(db, app)), 60_000);
  timer.unref();
}

async function sendAll(
  db: DatabaseSync,
  payload: { title: string; body: string; tag: string },
  app: FastifyInstance,
): Promise<number> {
  const rows = db.prepare('SELECT endpoint, subscription FROM core_push').all() as {
    endpoint: string;
    subscription: string;
  }[];
  let sent = 0;
  for (const r of rows) {
    try {
      await webpush.sendNotification(JSON.parse(r.subscription), JSON.stringify(payload), { vapidDetails: vapid(db) });
      sent++;
    } catch (e) {
      const code = (e as { statusCode?: number }).statusCode;
      if (code === 404 || code === 410) db.prepare('DELETE FROM core_push WHERE endpoint = ?').run(r.endpoint);
      else app.log.warn({ err: e }, 'push failed');
    }
  }
  return sent;
}

async function checkReminder(db: DatabaseSync, app: FastifyInstance) {
  try {
    const s = getSettings(db);
    if (!s.reminderEnabled) return;
    const now = Date.now();
    const day = logicalDay(now, s.dayStartHour, config.tz);
    // Only after the reminder hour, and before the day rolls over.
    const h = localHour(now, config.tz);
    if (h < s.reminderHour || h < s.dayStartHour) return;
    if (metaGet(db, 'reminder_sent_day') === day) return;
    const info = currentStreak(db, now);
    if (info.goalMetToday) return;
    metaSet(db, 'reminder_sent_day', day);
    const left = Math.max(1, Math.ceil((s.goalMinutes * 60 - info.todaySeconds) / 60));
    await sendAll(
      db,
      {
        title: 'Keep your streak',
        body: info.streak > 0 ? `${info.streak}-day streak — ${left} min to go today.` : `${left} min to go today.`,
        tag: 'reminder',
      },
      app,
    );
  } catch (e) {
    app.log.error({ err: e }, 'reminder check failed');
  }
}
