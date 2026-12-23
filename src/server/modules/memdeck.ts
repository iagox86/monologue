import type { DatabaseSync } from 'node:sqlite';
import { N, RANKS, buildQuestions, shuffle, acaanQuestion, type Question } from '../../shared/memdeck.ts';
import { dayNumber } from '../../shared/schedule.ts';
import type { ModuleCtx, PlanCtx, ServerModule, StoredEvent } from './types.ts';

// Memdeck: procedural spaced repetition over 104 items (52 positions x 2 directions).
// No LLM. Mistakes demote an item; correct-but-slow answers don't promote it.

/** A correct answer slower than this doesn't count as "known". */
export const SLOW_MS = 8000;
const DAY = 86_400_000;
/** Review interval per box (box 0 = due immediately). */
const INTERVAL_DAYS = [0, 1, 2, 4, 8, 16, 32];
const MAX_BOX = INTERVAL_DAYS.length - 1;

/** Questions in the daily mix, and the most never-seen items it introduces. */
export const DAILY_QUESTIONS = 24;
const MAX_NEW = 10;

type Dir = 'p2c' | 'c2p';
const isDir = (s: unknown): s is Dir => s === 'p2c' || s === 'c2p';
const isPos = (n: unknown): n is number => Number.isInteger(n) && (n as number) >= 1 && (n as number) <= N;

function createSchema(db: DatabaseSync) {
  db.exec(`
    -- One row per (kind, key). kind: p2c | c2p | next | prev (key = stack position), quad (key = rank index), acaan (key = 0).
    CREATE TABLE mod_memdeck_stats (
      kind TEXT NOT NULL,
      key INTEGER NOT NULL,
      box INTEGER NOT NULL DEFAULT 0,
      attempts INTEGER NOT NULL DEFAULT 0,
      errors INTEGER NOT NULL DEFAULT 0,
      total_ms INTEGER NOT NULL DEFAULT 0,
      timed INTEGER NOT NULL DEFAULT 0,
      last_ts INTEGER NOT NULL DEFAULT 0,
      due_ts INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (kind, key)
    );
    -- What you answered instead of the right thing (positions): used to drill look-alikes together.
    CREATE TABLE mod_memdeck_confusions (
      kind TEXT NOT NULL,
      key INTEGER NOT NULL,
      given INTEGER NOT NULL,
      n INTEGER NOT NULL DEFAULT 0,
      last_ts INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (kind, key, given)
    );
  `);
}

interface Answer {
  q?: unknown; pos?: unknown; rank?: unknown; ok?: unknown; ms?: unknown; given?: unknown; hints?: unknown;
}

function bump(db: DatabaseSync, kind: string, key: number, ts: number, ok: boolean, ms: number | null, promote: boolean) {
  const row = db.prepare('SELECT box FROM mod_memdeck_stats WHERE kind = ? AND key = ?').get(kind, key) as { box: number } | undefined;
  const prev = row?.box ?? 0;
  const box = !ok ? 0 : promote ? Math.min(prev + 1, MAX_BOX) : Math.max(prev, 1) ;
  // Interval counts from when it happened, not when it was uploaded.
  const due = ts + INTERVAL_DAYS[box] * DAY;
  db.prepare(
    `INSERT INTO mod_memdeck_stats (kind, key, box, attempts, errors, total_ms, timed, last_ts, due_ts)
     VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?)
     ON CONFLICT (kind, key) DO UPDATE SET box = excluded.box, attempts = attempts + 1,
       errors = errors + excluded.errors, total_ms = total_ms + excluded.total_ms, timed = timed + excluded.timed,
       last_ts = MAX(last_ts, excluded.last_ts), due_ts = excluded.due_ts`,
  ).run(kind, key, box, ok ? 0 : 1, ms ?? 0, ms == null ? 0 : 1, ts, due);
}

function ingestEvents({ db }: ModuleCtx, events: StoredEvent[]) {
  // Apply in time order so out-of-order uploads from several devices still converge sensibly.
  for (const e of [...events].sort((a, b) => a.ts - b.ts)) {
    if (e.type !== 'answer' || !e.payload || typeof e.payload !== 'object') continue;
    const a = e.payload as Answer;
    if (typeof a.ok !== 'boolean') continue;
    const ms = typeof a.ms === 'number' && a.ms >= 0 && a.ms < 600_000 ? Math.round(a.ms) : null;
    const hints = typeof a.hints === 'number' ? a.hints : 0;
    const clean = a.ok && hints === 0;

    if (isDir(a.q) && isPos(a.pos)) {
      const promote = clean && (ms === null || ms <= SLOW_MS);
      bump(db, a.q, a.pos, e.ts, clean, ms, promote);
      if (!a.ok && isPos(a.given) && a.given !== a.pos) {
        db.prepare(
          `INSERT INTO mod_memdeck_confusions (kind, key, given, n, last_ts) VALUES (?, ?, ?, 1, ?)
           ON CONFLICT (kind, key, given) DO UPDATE SET n = n + 1, last_ts = MAX(last_ts, excluded.last_ts)`,
        ).run(a.q, a.pos, a.given, e.ts);
      }
    } else if ((a.q === 'next' || a.q === 'prev') && isPos(a.pos)) {
      bump(db, a.q, a.pos, e.ts, clean, ms, clean && (ms === null || ms <= SLOW_MS));
    } else if (a.q === 'quad' && typeof a.rank === 'string' && RANKS.includes(a.rank as never)) {
      bump(db, 'quad', RANKS.indexOf(a.rank as never), e.ts, clean, ms, clean);
    } else if (a.q === 'half') {
      if (isPos(a.pos) && a.ok === false) bump(db, 'c2p', a.pos, e.ts, false, ms, false);
    } else if (a.q === 'acaan' || a.q === 'acaann') {
      bump(db, 'acaan', 0, e.ts, clean, ms, clean);
    }
  }
}

interface Stat { kind: string; key: number; box: number; attempts: number; errors: number; due_ts: number; last_ts: number }

/** Higher = needs practice sooner. Items that aren't due score 0 and are only used as filler. */
function priority(s: Stat, now: number): number {
  if (s.due_ts > now) return 0;
  const overdueDays = (now - s.due_ts) / DAY;
  const errRate = s.attempts ? s.errors / s.attempts : 0;
  return 1 + (s.box === 0 ? 3 : 0) + Math.min(overdueDays, 10) * 0.3 + errRate * 2;
}

export function planMix(db: DatabaseSync, now: number, rng: () => number = Math.random, day = '2026-01-01') {
  const rows = db.prepare("SELECT kind, key, box, attempts, errors, due_ts, last_ts FROM mod_memdeck_stats WHERE kind IN ('p2c','c2p')").all() as unknown as Stat[];
  const seen = new Map(rows.map((r) => [`${r.kind}:${r.key}`, r]));
  const chosen = new Map<string, Question>();
  const add = (kind: Dir, pos: number) => {
    const k = `${kind}:${pos}`;
    if (!chosen.has(k) && chosen.size < DAILY_QUESTIONS) chosen.set(k, { t: kind, pos });
  };

  // 1) Due items, most urgent first.
  const due = rows.filter((r) => priority(r, now) > 0).sort((a, b) => priority(b, now) - priority(a, now));
  for (const r of due) add(r.kind as Dir, r.key);

  // 2) Look-alikes: for the most-missed items, also drill what they get confused with.
  const conf = db.prepare('SELECT kind, key, given FROM mod_memdeck_confusions ORDER BY n DESC, last_ts DESC LIMIT 6').all() as unknown as { kind: Dir; key: number; given: number }[];
  for (const c of conf) {
    if (chosen.has(`${c.kind}:${c.key}`)) add(c.kind, c.given);
  }

  // 3) Introduce unseen items gradually.
  const unseen: [Dir, number][] = [];
  for (const kind of ['p2c', 'c2p'] as Dir[]) for (let pos = 1; pos <= N; pos++) if (!seen.has(`${kind}:${pos}`)) unseen.push([kind, pos]);
  for (const [kind, pos] of shuffle(unseen, rng).slice(0, MAX_NEW)) add(kind, pos);

  // 4) Filler: least recently practiced items that aren't due.
  const rest = rows.filter((r) => priority(r, now) === 0).sort((a, b) => a.last_ts - b.last_ts);
  for (const r of rest) add(r.kind as Dir, r.key);
  // Still short (e.g. brand new, everything unseen): random items.
  for (const [kind, pos] of shuffle(unseen, rng)) add(kind, pos);

  const qs: Question[] = shuffle([...chosen.values()], rng);

  // Four-of-a-kind and ACAAN appear periodically so they don't go stale.
  const dn = dayNumber(day);
  if (dn % 2 === 0) qs.push(...buildQuestions('quads', rng).slice(0, 1));
  if (dn % 3 === 0) qs.push(...Array.from({ length: 3 }, () => acaanQuestion(rng)));

  // "Weak" items for flashcards: have been missed, worst first.
  const weak = rows
    .filter((r) => r.errors > 0 && (r.box <= 1 || r.due_ts <= now))
    .sort((a, b) => b.errors / b.attempts - a.errors / a.attempts || b.errors - a.errors)
    .slice(0, 20)
    .map((r) => ({ k: r.kind as Dir, pos: r.key }));

  const known = rows.filter((r) => r.box >= 3).length;
  return { questions: qs, weak, summary: { seen: rows.length, known, total: 2 * N } };
}

export const memdeck: ServerModule = {
  routes(app, { db }) {
    /** Per-card stats for the stats screen. */
    app.post('/stats', async () => ({
      stats: db.prepare("SELECT kind, key, box, attempts, errors, total_ms AS totalMs, timed FROM mod_memdeck_stats WHERE kind IN ('p2c','c2p','next','prev')").all(),
    }));
  },
  id: 'memdeck',
  name: 'Memdeck (Mnemonica)',
  offline: true,
  schemaVersion: 1,
  createSchema,
  ingestEvents,
  planLesson({ db, day, now }: PlanCtx) {
    const mix = planMix(db, now, Math.random, day);
    return {
      v: 1,
      module: 'memdeck',
      kind: 'memdeck',
      title: 'Memdeck daily mix',
      estimateMinutes: 5,
      data: mix,
    };
  },
};
