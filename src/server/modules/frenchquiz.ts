import type { DatabaseSync } from 'node:sqlite';
import type { QuizCard, QuizLesson } from '../../shared/quiz.ts';
import { shuffle } from '../../shared/memdeck.ts';
import { resolve, shorten } from './french/dict.ts';
import { cachedTrans, paraText } from './french/index.ts';
import { segmentParagraph, type Sentence } from './french/text.ts';
import type { ModuleCtx, PlanCtx, ServerModule, StoredEvent } from './types.ts';

// French review: spaced-repetition cards made from what you looked up in the reader (words, clauses, sentences),
// questions you asked the tutor, corrections from French improv, and asides. No LLM: the English comes from the
// dictionary and translations already cached while reading, the rest from your own saved material.

const DAY = 86_400_000;
const INTERVAL_DAYS = [0, 1, 2, 4, 8, 16, 32];
const MAX_BOX = INTERVAL_DAYS.length - 1;
const MAX_ANSWER = 700;

function createSchema(db: DatabaseSync) {
  db.exec(`
    -- One row per card; the content is rebuilt from its source when a lesson is planned.
    -- id = kind:ref (word:<form>, phrase:<book>:<para>:<form>:<level>, qa|fix|aside:<source id>).
    CREATE TABLE mod_frenchquiz_cards (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      ref TEXT NOT NULL,
      created_ts INTEGER NOT NULL,
      box INTEGER NOT NULL DEFAULT 0,
      attempts INTEGER NOT NULL DEFAULT 0,
      errors INTEGER NOT NULL DEFAULT 0,
      last_ts INTEGER NOT NULL DEFAULT 0,
      due_ts INTEGER NOT NULL DEFAULT 0
    );
  `);
}

/** Create a card for every source item that doesn't have one yet. */
export function syncCards(db: DatabaseSync) {
  const exec = (sql: string) => db.exec(sql);
  // Words looked up at the word level; the most recent lookup gives the context.
  exec(`INSERT OR IGNORE INTO mod_frenchquiz_cards (id, kind, ref, created_ts)
        SELECT 'word:' || form, 'word', form, MAX(ts) FROM mod_french_lookups WHERE level = 1 GROUP BY form`);
  // Clauses and sentences that needed a translation.
  exec(`INSERT OR IGNORE INTO mod_frenchquiz_cards (id, kind, ref, created_ts)
        SELECT 'phrase:' || book_id || ':' || para || ':' || form || ':' || MAX(level), 'phrase',
               book_id || ':' || para || ':' || form || ':' || MAX(level), MAX(ts)
        FROM mod_french_lookups WHERE level >= 2 GROUP BY book_id, para, form`);
  exec(`INSERT OR IGNORE INTO mod_frenchquiz_cards (id, kind, ref, created_ts)
        SELECT 'qa:' || id, 'qa', id, ts FROM mod_french_questions`);
  exec(`INSERT OR IGNORE INTO mod_frenchquiz_cards (id, kind, ref, created_ts)
        SELECT 'fix:' || id, 'fix', id, ts FROM mod_frenchimprov_corrections`);
  exec(`INSERT OR IGNORE INTO mod_frenchquiz_cards (id, kind, ref, created_ts)
        SELECT 'aside:' || id, 'aside', id, ts FROM core_events
        WHERE module = 'frenchimprov' AND type = 'aside' AND feedback = 1`);
}

// ---------------------------------------------------------------- card content
interface Located { sentences: Sentence[]; si: number; ci: number; tokIdx: number; text: string }

/** Find the first sentence of a paragraph that contains the word (by lookup key). */
function locate(db: DatabaseSync, book: number, para: number, key: string): Located | null {
  const row = paraText(db, book, para);
  if (!row) return null;
  const sentences = segmentParagraph(row.text);
  for (let si = 0; si < sentences.length; si++) {
    const cls = sentences[si].clauses;
    for (let ci = 0; ci < cls.length; ci++) {
      const tokIdx = cls[ci].tokens.findIndex((t) => t.k === key);
      if (tokIdx >= 0) return { sentences, si, ci, tokIdx, text: row.text };
    }
  }
  return null;
}

const clip = (s: string, n = MAX_ANSWER) => (s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s);

function wordCard(db: DatabaseSync, form: string): QuizCard | null {
  const alts = resolve(db, form);
  const en = alts?.[0]?.en;
  if (!alts || !en) return null;
  const hint = `${shorten(en, 70)}${alts[0].lemma !== form ? ` (from ${alts[0].lemma})` : ''}`;
  // Context: where the word was last looked up.
  const at = db.prepare('SELECT book_id AS book, para FROM mod_french_lookups WHERE form = ? AND level = 1 ORDER BY ts DESC LIMIT 1').get(form) as
    | { book: number; para: number } | undefined;
  const loc = at && locate(db, at.book, at.para, form);
  const id = `word:${form}`;
  if (!loc) return { id, kind: 'word', mode: 'type', task: 'Which French word means…', front: shorten(en, 70), answer: form, extra: alts[0].lemma !== form ? `from ${alts[0].lemma}` : undefined };
  const sentence = loc.sentences[loc.si];
  let seen = false;
  const front = sentence.clauses.flatMap((c) => c.tokens).map((t) => (!seen && t.k === form ? ((seen = true), '____') : t.t)).join('');
  const surface = sentence.clauses[loc.ci].tokens[loc.tokIdx].t;
  const tr = cachedTrans(db, at!.book, at!.para, loc.sentences)?.[loc.si]?.en;
  return { id, kind: 'word', mode: 'type', task: 'Fill in the missing word', front, hint, answer: surface, extra: tr ? clip(tr) : undefined };
}

function phraseCard(db: DatabaseSync, ref: string): QuizCard | null {
  const m = ref.match(/^(\d+):(\d+):(.+):([23])$/);
  if (!m) return null;
  const [, book, para, form, level] = m;
  const loc = locate(db, Number(book), Number(para), form);
  if (!loc) return null;
  const tr = cachedTrans(db, Number(book), Number(para), loc.sentences)?.[loc.si];
  const sentence = loc.sentences[loc.si];
  const clause = sentence.clauses[loc.ci];
  const en = level === '3' ? tr?.en : tr?.clauses?.[loc.ci] ?? undefined;
  if (!en) return null;
  const text = (level === '3' ? sentence.text : clause.text).trim();
  return { id: `phrase:${ref}`, kind: 'phrase', mode: 'reveal', task: `What does this mean? (you looked up “${form}”)`, front: text, answer: clip(en), extra: level === '2' ? `In context: ${sentence.text.trim()}` : undefined };
}

function qaCard(db: DatabaseSync, id: string): QuizCard | null {
  const r = db.prepare('SELECT selection, question, answer FROM mod_french_questions WHERE id = ?').get(id) as { selection: string; question: string; answer: string } | undefined;
  if (!r) return null;
  return { id: `qa:${id}`, kind: 'qa', mode: 'reveal', task: 'You asked about this text. What was the answer?', front: `“${clip(r.selection, 200)}”\n${r.question}`, answer: clip(r.answer) };
}

function fixCard(db: DatabaseSync, id: string): QuizCard | null {
  const r = db.prepare('SELECT original, fixed, note FROM mod_frenchimprov_corrections WHERE id = ?').get(id) as { original: string; fixed: string; note: string | null } | undefined;
  if (!r) return null;
  return { id: `fix:${id}`, kind: 'fix', mode: 'type', task: 'You wrote this in a scene. Type the corrected version', front: r.original, answer: r.fixed, extra: r.note ?? undefined };
}

function asideCard(db: DatabaseSync, id: string): QuizCard | null {
  const r = db.prepare('SELECT payload FROM core_events WHERE id = ?').get(id) as { payload: string } | undefined;
  if (!r) return null;
  try {
    const p = JSON.parse(r.payload) as { question?: unknown; answer?: unknown };
    if (typeof p.question !== 'string' || typeof p.answer !== 'string') return null;
    return { id: `aside:${id}`, kind: 'aside', mode: 'reveal', task: 'You asked this mid-scene. Recall the answer', front: clip(p.question, 300), answer: clip(p.answer) };
  } catch {
    return null;
  }
}

export function buildCard(db: DatabaseSync, kind: string, ref: string): QuizCard | null {
  switch (kind) {
    case 'word': return wordCard(db, ref);
    case 'phrase': return phraseCard(db, ref);
    case 'qa': return qaCard(db, ref);
    case 'fix': return fixCard(db, ref);
    case 'aside': return asideCard(db, ref);
    default: return null;
  }
}

// ---------------------------------------------------------------- planning
interface CardRow { id: string; kind: string; ref: string; box: number; attempts: number; errors: number; due_ts: number; created_ts: number }

export function planQuiz(db: DatabaseSync, now: number, count: number, rng: () => number = Math.random): QuizLesson {
  syncCards(db);
  const rows = db.prepare('SELECT id, kind, ref, box, attempts, errors, due_ts, created_ts FROM mod_frenchquiz_cards').all() as unknown as CardRow[];
  const due = rows.filter((r) => r.attempts > 0 && r.due_ts <= now).sort((a, b) => (b.errors / b.attempts - a.errors / a.attempts) || a.due_ts - b.due_ts);
  const fresh = rows.filter((r) => r.attempts === 0).sort((a, b) => b.created_ts - a.created_ts);
  const later = rows.filter((r) => r.attempts > 0 && r.due_ts > now).sort((a, b) => a.due_ts - b.due_ts);
  const stats = { total: rows.length, due: due.length, fresh: fresh.length };
  if (!rows.length) {
    return { cards: [], stats, empty: 'Nothing to review yet. Words you look up in the French reader, questions you ask, and corrections from French improv become cards here.' };
  }

  // Due cards first, with new ones mixed in (at most ~60%), then the soonest-due as filler.
  const maxFresh = Math.max(2, Math.ceil(count * 0.6));
  const order: CardRow[] = [];
  let f = 0;
  const dueQ = [...due];
  while (order.length < count * 3 && (dueQ.length || f < Math.min(fresh.length, maxFresh * 2))) {
    if (dueQ.length) order.push(dueQ.shift()!);
    if (f < fresh.length && (order.length % 2 === 0 || !dueQ.length)) order.push(fresh[f++]);
  }
  order.push(...later);

  const cards: QuizCard[] = [];
  let nFresh = 0;
  for (const r of order) {
    if (cards.length >= count) break;
    if (r.attempts === 0 && nFresh >= maxFresh) continue;
    const c = buildCard(db, r.kind, r.ref);
    if (!c) continue; // its source is gone, or the English isn't available (yet)
    c.fresh = r.attempts === 0;
    if (c.fresh) nFresh++;
    cards.push(c);
  }
  return { cards: shuffle(cards, rng), stats };
}

// ---------------------------------------------------------------- answers
function ingestEvents(ctx: ModuleCtx, events: StoredEvent[]) {
  const { db } = ctx;
  const get = db.prepare('SELECT box FROM mod_frenchquiz_cards WHERE id = ?');
  const put = db.prepare('UPDATE mod_frenchquiz_cards SET box = ?, attempts = attempts + 1, errors = errors + ?, last_ts = MAX(last_ts, ?), due_ts = ? WHERE id = ?');
  let any = false;
  for (const e of [...events].sort((a, b) => a.ts - b.ts)) {
    const p = e.payload as { id?: unknown; ok?: unknown } | null;
    if (e.type !== 'answer' || !p || typeof p.id !== 'string' || typeof p.ok !== 'boolean') continue;
    const row = get.get(p.id) as { box: number } | undefined;
    if (!row) continue;
    const box = p.ok ? Math.min(row.box + 1, MAX_BOX) : 0;
    put.run(box, p.ok ? 0 : 1, e.ts, e.ts + INTERVAL_DAYS[box] * DAY, p.id);
    any = true;
  }
  if (any) ctx.replan(); // so the next lesson reflects what was just reviewed
}

export const frenchquiz: ServerModule = {
  id: 'frenchquiz',
  name: 'French review',
  offline: true,
  schemaVersion: 1,
  createSchema,
  ingestEvents,
  planLesson({ db, now, minutes }: PlanCtx) {
    // ~2 cards a minute; 5 minutes unless the plan says otherwise.
    const count = Math.max(6, Math.min(40, Math.round((minutes ?? 5) * 2.5)));
    const data = planQuiz(db, now, count);
    return { v: 1, module: 'frenchquiz', kind: 'frenchquiz', title: 'French review', estimateMinutes: minutes ?? 5, data };
  },
};
