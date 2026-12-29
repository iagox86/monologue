import type { FastifyInstance } from 'fastify';
import type { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { config } from '../../config.ts';
import { LlmUnavailable } from '../../llm.ts';
import type { FrAlt, FrLessonData, FrPara } from '../../../shared/french.ts';
import type { LessonPayload } from '../../../shared/types.ts';
import type { ModuleCtx, PlanCtx, ServerModule, StoredEvent } from '../types.ts';
import { buildDict, resolve } from './dict.ts';
import { parseEpub } from './epub.ts';
import { isMobi, parseMobi } from './mobi.ts';
import { segmentParagraph, type Sentence } from './text.ts';
import { glossWords, translateParagraphs, type SentTrans } from './translate.ts';
import { chat } from '../../llm.ts';

// ---- tuning ----
/** About how many words make a lesson, and how many more are cached for "I have more time". */
const TARGET_WORDS = 900;
const MIN_PARAS = 3;
/** Paragraphs to keep translated ahead of the reader. */
const WARM_AHEAD = 30;
/** How long building a lesson waits for translations before shipping without some. */
const TRANSLATE_WAIT_MS = 4 * 60_000;
const BEFORE_PARAS = 2;
const MAX_FALLBACK_GLOSSES = 40;

const dataDir = () => path.join(config.dataDir, 'french');
const dictPath = () => config.french.dictPath ?? path.join(dataDir(), 'kaikki-French.jsonl');

// ---------------------------------------------------------------- schema
function createSchema(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE mod_french_books (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      author TEXT NOT NULL,
      sha TEXT NOT NULL UNIQUE,
      n_paras INTEGER NOT NULL,
      n_words INTEGER NOT NULL,
      start_idx INTEGER NOT NULL,   -- first paragraph worth reading (skips front matter)
      end_idx INTEGER NOT NULL,     -- exclusive (stops before back-matter boilerplate)
      imported_at INTEGER NOT NULL,
      prepared INTEGER NOT NULL DEFAULT 0   -- dictionary built for this book
    );
    CREATE TABLE mod_french_paras (
      book_id INTEGER NOT NULL,
      idx INTEGER NOT NULL,
      text TEXT NOT NULL,
      heading INTEGER NOT NULL,
      PRIMARY KEY (book_id, idx)
    );
    -- form -> JSON RawEntry[]; src 'wikt' (Wiktionary) or 'llm' (fallback for names/old spellings)
    CREATE TABLE mod_french_dict (
      form TEXT PRIMARY KEY,
      data TEXT NOT NULL,
      src TEXT NOT NULL
    );
    -- cached per-paragraph translations; n guards against a changed sentence segmentation
    CREATE TABLE mod_french_trans (
      book_id INTEGER NOT NULL,
      idx INTEGER NOT NULL,
      n INTEGER NOT NULL,
      data TEXT NOT NULL,
      model TEXT,
      ts INTEGER NOT NULL,
      PRIMARY KEY (book_id, idx)
    );
    -- furthest paragraph completed
    CREATE TABLE mod_french_state (
      book_id INTEGER PRIMARY KEY,
      furthest INTEGER NOT NULL
    );
    -- lookups the reader made (feeds future quizzes)
    CREATE TABLE mod_french_lookups (
      id TEXT PRIMARY KEY,
      book_id INTEGER NOT NULL,
      para INTEGER NOT NULL,
      form TEXT NOT NULL,
      lemma TEXT,
      level INTEGER NOT NULL,
      ts INTEGER NOT NULL
    );
    CREATE INDEX mod_french_lookups_form ON mod_french_lookups (form, ts);
  `);
  migrate(db, 1);
}

/** v1 -> v2: questions asked about the text (and the answers), for quizzes. Keeps all existing data. */
function migrate(db: DatabaseSync, from: number) {
  if (from < 2) {
    db.exec(`CREATE TABLE IF NOT EXISTS mod_french_questions (
      id TEXT PRIMARY KEY,
      book_id INTEGER NOT NULL,
      para INTEGER NOT NULL,
      selection TEXT NOT NULL,
      question TEXT NOT NULL,
      answer TEXT NOT NULL,
      ts INTEGER NOT NULL
    )`);
  }
}

// ---------------------------------------------------------------- books
interface BookRow {
  id: number; title: string; author: string; n_paras: number; n_words: number;
  start_idx: number; end_idx: number; prepared: number;
}

const BACK_MATTER = /télécharger|bibebook|ebooksgratuits|gutenberg|licence|www\./i;

export function readableRange(paras: { text: string; heading: boolean }[]): { start: number; end: number } {
  // Skip front matter: begin at the first heading in the opening stretch (title page, copyright, ...).
  let start = paras.findIndex((p, i) => i < 60 && p.heading);
  // Books without heading markup (some MOBI): look for a chapter-like opening line instead.
  if (start < 0) start = paras.findIndex((p, i) => i < 60 && p.text.length < 80 && /^(prologue|chapitre|partie|premi[eè]re? |\d+\s+\S)/i.test(p.text));
  if (start < 0) start = 0;
  // Stop before boilerplate near the end ("Télécharger la suite", download-site credits).
  let end = paras.length;
  for (let i = Math.max(start + 1, paras.length - 15); i < paras.length; i++) {
    if (BACK_MATTER.test(paras[i].text)) {
      end = i;
      break;
    }
  }
  return { start, end };
}

export function importBook(db: DatabaseSync, bytes: Uint8Array): { id: number; existed: boolean; title: string; paras: number; words: number } {
  const sha = crypto.createHash('sha256').update(bytes).digest('hex');
  const ex = db.prepare('SELECT id, title, n_paras, n_words FROM mod_french_books WHERE sha = ?').get(sha) as
    | { id: number; title: string; n_paras: number; n_words: number }
    | undefined;
  if (ex) return { id: ex.id, existed: true, title: ex.title, paras: ex.n_paras, words: ex.n_words };

  const book = isMobi(bytes) ? parseMobi(bytes) : parseEpub(bytes);
  const { start, end } = readableRange(book.paras);
  const words = book.paras.slice(start, end).reduce((n, p) => n + p.text.split(/\s+/).length, 0);
  const title = book.title.replace(/^.*? - (?=.)/, (m) => (book.author && m.startsWith(book.author) ? '' : m)) || book.title;

  db.exec('BEGIN');
  try {
    const r = db
      .prepare('INSERT INTO mod_french_books (title, author, sha, n_paras, n_words, start_idx, end_idx, imported_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(title, book.author, sha, book.paras.length, words, start, end, Date.now());
    const id = Number(r.lastInsertRowid);
    const ins = db.prepare('INSERT INTO mod_french_paras (book_id, idx, text, heading) VALUES (?,?,?,?)');
    book.paras.forEach((p, i) => ins.run(id, i, p.text, p.heading ? 1 : 0));
    db.prepare('INSERT INTO mod_french_state (book_id, furthest) VALUES (?, ?)').run(id, start - 1);
    db.exec('COMMIT');
    return { id, existed: false, title, paras: book.paras.length, words };
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

/** The book being read: the newest one that isn't finished (else the newest). */
function activeBook(db: DatabaseSync): (BookRow & { furthest: number }) | undefined {
  const rows = db
    .prepare('SELECT b.*, s.furthest FROM mod_french_books b JOIN mod_french_state s ON s.book_id = b.id ORDER BY b.id DESC')
    .all() as unknown as (BookRow & { furthest: number })[];
  return rows.find((b) => b.furthest < b.end_idx - 1) ?? rows[0];
}

export const paraText = (db: DatabaseSync, bookId: number, idx: number) =>
  db.prepare('SELECT text, heading FROM mod_french_paras WHERE book_id = ? AND idx = ?').get(bookId, idx) as
    | { text: string; heading: number }
    | undefined;

// ---------------------------------------------------------------- background job
interface JobStatus {
  step: 'idle' | 'dict' | 'translate' | 'done' | 'error';
  detail: string;
  error?: string;
}
const job: JobStatus = { step: 'idle', detail: '' };
const warmStatus = { running: false, done: 0, total: 0, failed: 0, lastError: '' };
let preparing: Promise<void> | null = null;

async function download(url: string, dest: string) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const part = dest + '.part';
  const res = await fetch(url);
  if (!res.ok || !res.body) throw new Error(`dictionary download failed: HTTP ${res.status}`);
  await pipeline(Readable.fromWeb(res.body as never), fs.createWriteStream(part));
  fs.renameSync(part, dest);
}

function bookForms(db: DatabaseSync, bookId: number): Set<string> {
  const forms = new Set<string>();
  const rows = db.prepare('SELECT text FROM mod_french_paras WHERE book_id = ?').all(bookId) as { text: string }[];
  for (const r of rows) {
    for (const s of segmentParagraph(r.text)) {
      for (const c of s.clauses) {
        for (const t of c.tokens) {
          if (!t.k) continue;
          forms.add(t.k);
          forms.add(t.t);
          forms.add(t.k[0].toUpperCase() + t.k.slice(1));
        }
      }
    }
  }
  return forms;
}

async function ensureDict(db: DatabaseSync, book: BookRow) {
  if (book.prepared) return;
  const p = dictPath();
  if (!fs.existsSync(p)) {
    job.step = 'dict';
    job.detail = 'downloading the French dictionary (about 590 MB, once)';
    await download(config.french.dictUrl, p);
  }
  job.step = 'dict';
  job.detail = 'building the dictionary for this book';
  await buildDict(db, p, bookForms(db, book.id));
  db.prepare('UPDATE mod_french_books SET prepared = 1 WHERE id = ?').run(book.id);
}

/** Dictionary + translations for the next stretch, then rebuild the lesson plan. */
export function prepare(db: DatabaseSync, ctx: { replan(): void }): Promise<void> {
  if (preparing) return preparing;
  preparing = (async () => {
    try {
      job.error = undefined;
      const book = activeBook(db);
      if (!book) return;
      await ensureDict(db, book);
      ctx.replan(); // the lesson can now show word glosses
      job.step = 'translate';
      job.detail = 'translating ahead (clauses and sentences)';
      await warm(db, book.id, Math.max(book.start_idx, book.furthest + 1), book.end_idx);
      job.step = 'done';
      job.detail = '';
      ctx.replan();
    } catch (e) {
      job.step = 'error';
      job.error = (e as Error).message;
      console.error('french prepare failed:', e);
    } finally {
      preparing = null;
    }
  })();
  return preparing;
}

// ---------------------------------------------------------------- translations
/** Paragraphs per LLM call are grouped up to about this many words (per-call overhead dominates). */
const BATCH_WORDS = 350;
const MAX_BATCH_PARAS = 4;

export function cachedTrans(db: DatabaseSync, bookId: number, idx: number, sentences: Sentence[]): SentTrans[] | null {
  const r = db.prepare('SELECT n, data FROM mod_french_trans WHERE book_id = ? AND idx = ?').get(bookId, idx) as
    | { n: number; data: string }
    | undefined;
  return r && r.n === sentences.length ? (JSON.parse(r.data) as SentTrans[]) : null;
}

/** At most `concurrency` LLM calls at once, across every caller. */
let active = 0;
const waiting: (() => void)[] = [];
async function limited<T>(f: () => Promise<T>): Promise<T> {
  while (active >= config.french.concurrency) await new Promise<void>((r) => waiting.push(r));
  active++;
  try {
    return await f();
  } finally {
    active--;
    waiting.shift()?.();
  }
}

const pendingTrans = new Map<string, Promise<void>>();

/**
 * Make sure these paragraphs are translated and cached, batching several per LLM call.
 * Never throws: a paragraph that can't be translated simply stays uncached.
 */
export async function ensureTranslated(db: DatabaseSync, bookId: number, idxs: number[]): Promise<void> {
  const waits: Promise<void>[] = [];
  const todo: { idx: number; sentences: Sentence[]; words: number }[] = [];
  for (const idx of idxs) {
    const inflight = pendingTrans.get(`${bookId}:${idx}`);
    if (inflight) {
      waits.push(inflight);
      continue;
    }
    const row = paraText(db, bookId, idx);
    if (!row) continue;
    const sentences = segmentParagraph(row.text);
    if (!cachedTrans(db, bookId, idx, sentences)) todo.push({ idx, sentences, words: wordsIn(row.text) });
  }

  // Group consecutive paragraphs into batches.
  const batches: (typeof todo)[] = [];
  let cur: typeof todo = [];
  let curWords = 0;
  for (const t of todo) {
    if (cur.length && (curWords + t.words > BATCH_WORDS || cur.length >= MAX_BATCH_PARAS)) {
      batches.push(cur);
      cur = [];
      curWords = 0;
    }
    cur.push(t);
    curWords += t.words;
  }
  if (cur.length) batches.push(cur);

  const model = config.french.model || config.llm.model || null;
  for (const batch of batches) {
    const p = limited(async () => {
      try {
        const results = await translateParagraphs(batch.map((b) => b.sentences), config.french.model);
        const put = db.prepare(
          'INSERT INTO mod_french_trans (book_id, idx, n, data, model, ts) VALUES (?,?,?,?,?,?) ON CONFLICT (book_id, idx) DO UPDATE SET n = excluded.n, data = excluded.data, model = excluded.model, ts = excluded.ts',
        );
        results.forEach((r, i) => {
          if (r) {
            put.run(bookId, batch[i].idx, batch[i].sentences.length, JSON.stringify(r), model, Date.now());
            warmStatus.done++;
          } else {
            warmStatus.failed++;
            warmStatus.lastError = `paragraph ${batch[i].idx}: the model's answer didn't line up`;
          }
        });
      } catch (e) {
        warmStatus.failed += batch.length;
        warmStatus.lastError = (e as Error).message;
      }
    }).finally(() => batch.forEach((b) => pendingTrans.delete(`${bookId}:${b.idx}`)));
    for (const b of batch) pendingTrans.set(`${bookId}:${b.idx}`, p);
    waits.push(p);
  }
  await Promise.all(waits);
}

/** Translate up to WARM_AHEAD paragraphs from `from` (those not already cached). */
async function warm(db: DatabaseSync, bookId: number, from: number, end: number) {
  const idxs: number[] = [];
  for (let i = from; i < Math.min(end, from + WARM_AHEAD); i++) idxs.push(i);
  warmStatus.running = true;
  warmStatus.done = 0;
  warmStatus.failed = 0;
  warmStatus.total = idxs.filter((i) => {
    const row = paraText(db, bookId, i);
    return row && !cachedTrans(db, bookId, i, segmentParagraph(row.text));
  }).length;
  try {
    await ensureTranslated(db, bookId, idxs);
  } finally {
    warmStatus.running = false;
  }
}

// ---------------------------------------------------------------- lesson
function emptyLesson(reason: NonNullable<FrLessonData['empty']>, book?: BookRow): LessonPayload {
  const data: FrLessonData = {
    empty: reason,
    book: book && { id: book.id, title: book.title, author: book.author },
    before: [], paras: [], target: 0, total: book ? book.end_idx - book.start_idx : 0, gloss: {},
  };
  return { v: 1, module: 'french', kind: 'french', title: 'French reading', estimateMinutes: 0, data };
}

const wordsIn = (t: string) => t.split(/\s+/).length;

function buildPara(db: DatabaseSync, bookId: number, idx: number): { para: FrPara; sentences: Sentence[] } | null {
  const row = paraText(db, bookId, idx);
  if (!row) return null;
  const sentences = segmentParagraph(row.text);
  const trans = cachedTrans(db, bookId, idx, sentences);
  const para: FrPara = {
    i: idx,
    h: !!row.heading,
    s: sentences.map((s, si) => ({
      en: trans?.[si]?.en ?? null,
      cl: s.clauses.map((c, ci) => ({ en: trans?.[si]?.clauses?.[ci] ?? null, tk: c.tokens })),
    })),
  };
  return { para, sentences };
}

/** Dictionary entries for every word in the lesson; names and old spellings fall back to the LLM. */
async function buildGlossary(db: DatabaseSync, paras: FrPara[]): Promise<Record<string, FrAlt[]>> {
  const gloss: Record<string, FrAlt[]> = {};
  const missing = new Map<string, string>(); // key -> a sentence it appears in
  for (const p of paras) {
    for (const s of p.s) {
      const sentence = s.cl.map((c) => c.tk.map((t) => t.t).join('')).join('');
      for (const c of s.cl) {
        for (const t of c.tk) {
          if (!t.k || gloss[t.k] || missing.has(t.k)) continue;
          const alts = resolve(db, t.k);
          if (alts) gloss[t.k] = alts;
          else missing.set(t.k, sentence);
        }
      }
    }
  }

  const todo = [...missing].filter(([k]) => !/[./@]|^https?/.test(k)).slice(0, MAX_FALLBACK_GLOSSES);
  if (todo.length) {
    try {
      const got = await glossWords(todo.map(([word, sentence]) => ({ word, sentence })), config.french.model);
      const put = db.prepare("INSERT OR IGNORE INTO mod_french_dict (form, data, src) VALUES (?, ?, 'llm')");
      for (const [word, g] of Object.entries(got)) {
        put.run(word, JSON.stringify([{ p: g.pos ?? '', s: [{ g: g.en }] }]));
        const alts = resolve(db, word);
        if (alts) gloss[word] = alts.map((a) => ({ ...a, form: 'AI guess' }));
      }
    } catch (e) {
      if (!(e instanceof LlmUnavailable)) console.error('fallback glosses failed:', e);
    }
  }
  return gloss;
}

/** Changes whenever reading progress or the cached translations/dictionary do, i.e. whenever a lesson would differ. */
function lessonStamp(db: DatabaseSync): string | null {
  const book = activeBook(db);
  if (!book || !book.prepared) return null;
  const n = (db.prepare('SELECT COUNT(*) AS n FROM mod_french_trans WHERE book_id = ?').get(book.id) as { n: number }).n;
  return `${book.id}:${Math.max(book.start_idx, book.furthest + 1)}:${book.end_idx}:${n}`;
}

export async function planLesson({ db, minutes }: PlanCtx): Promise<LessonPayload> {
  // ~60 words a minute while looking things up; the old fixed size was 900 words (~15 min).
  const targetWords = minutes ? Math.round(minutes * 60) : TARGET_WORDS;
  const bufferWords = Math.round(targetWords * 0.8);
  const book = activeBook(db);
  if (!book) return emptyLesson('no-book');
  if (!book.prepared) return emptyLesson('preparing', book);

  const next = Math.max(book.start_idx, book.furthest + 1);
  if (next >= book.end_idx) return emptyLesson('finished', book);

  // Paragraphs: the lesson proper (enough to reach ~TARGET_WORDS, at least MIN_PARAS), then a buffer.
  const idxs: number[] = [];
  let words = 0;
  let target = 0;
  for (let i = next; i < book.end_idx && words < targetWords + bufferWords; i++) {
    idxs.push(i);
    words += wordsIn(paraText(db, book.id, i)!.text);
    if (!target && words >= targetWords && idxs.length >= MIN_PARAS) target = idxs.length;
  }
  if (!target) target = idxs.length;

  // Translations: wait (bounded) for any that aren't cached yet.
  await Promise.race([ensureTranslated(db, book.id, idxs), new Promise((r) => setTimeout(r, TRANSLATE_WAIT_MS).unref())]);

  const paras = idxs.map((i) => buildPara(db, book.id, i)!.para);
  const before: FrPara[] = [];
  for (let i = next - 1; i >= book.start_idx && before.length < BEFORE_PARAS; i--) {
    const b = buildPara(db, book.id, i);
    if (b && !b.para.h) before.unshift(b.para);
  }
  const gloss = await buildGlossary(db, [...before, ...paras]);

  const data: FrLessonData = {
    book: { id: book.id, title: book.title, author: book.author },
    before, paras, target, total: book.end_idx, gloss,
  };
  return { v: 1, module: 'french', kind: 'french', title: `French reading: ${book.title}`, estimateMinutes: minutes ?? 15, data };
}

// ---------------------------------------------------------------- events
function ingestEvents(ctx: ModuleCtx, events: StoredEvent[]) {
  const { db } = ctx;
  let advanced: { book: number; para: number } | null = null;
  const log = db.prepare('INSERT OR IGNORE INTO mod_french_lookups (id, book_id, para, form, lemma, level, ts) VALUES (?,?,?,?,?,?,?)');
  const progress = db.prepare('UPDATE mod_french_state SET furthest = MAX(furthest, ?) WHERE book_id = ?');
  const isInt = (n: unknown): n is number => Number.isInteger(n);
  for (const e of events) {
    const p = e.payload as Record<string, unknown> | null;
    if (!p || typeof p !== 'object' || !isInt(p.book)) continue;
    if (e.type === 'progress' && isInt(p.para)) {
      progress.run(p.para, p.book);
      advanced = { book: p.book, para: p.para };
    } else if (e.type === 'question' && isInt(p.para) && typeof p.selection === 'string' && typeof p.question === 'string' && typeof p.answer === 'string') {
      db.prepare('INSERT OR IGNORE INTO mod_french_questions (id, book_id, para, selection, question, answer, ts) VALUES (?,?,?,?,?,?,?)')
        .run(e.id, p.book, p.para, p.selection.slice(0, 400), p.question.slice(0, 500), p.answer.slice(0, 4000), e.ts);
    } else if (e.type === 'lookup' && isInt(p.para) && typeof p.form === 'string' && isInt(p.level) && p.level >= 1 && p.level <= 3) {
      log.run(e.id, p.book, p.para, p.form.slice(0, 80), typeof p.lemma === 'string' ? p.lemma.slice(0, 80) : null, p.level, e.ts);
    }
  }
  if (advanced) {
    const { book, para } = advanced;
    const b = db.prepare('SELECT end_idx FROM mod_french_books WHERE id = ?').get(book) as { end_idx: number } | undefined;
    // Keep translations ahead of the reader (best effort).
    if (b) void warm(db, book, para + 1, b.end_idx).catch(() => {});
  }
}

// ---------------------------------------------------------------- routes
function routes(app: FastifyInstance, ctx: ModuleCtx) {
  const { db } = ctx;
  const bodyLimit = 80 * 1024 * 1024;
  for (const type of ['application/epub+zip', 'application/octet-stream']) {
    app.addContentTypeParser(type, { parseAs: 'buffer', bodyLimit }, (_req, body, done) => done(null, body));
  }

  app.post('/import', async (req, reply) => {
    const body = req.body as Buffer | undefined;
    if (!Buffer.isBuffer(body) || body.length < 100) return reply.code(400).send({ error: 'Send the .epub or .mobi file as the request body.' });
    try {
      const r = importBook(db, new Uint8Array(body));
      void prepare(db, ctx);
      return r;
    } catch (e) {
      return reply.code(422).send({ error: (e as Error).message });
    }
  });

  app.post('/prepare', async () => {
    void prepare(db, ctx);
    return { ok: true };
  });

  app.get('/status', async () => {
    const books = db
      .prepare(
        'SELECT b.id, b.title, b.author, b.n_paras AS paras, b.n_words AS words, b.start_idx AS start, b.end_idx AS end, b.prepared, s.furthest FROM mod_french_books b JOIN mod_french_state s ON s.book_id = b.id ORDER BY b.id',
      )
      .all();
    let downloaded: number | undefined;
    try {
      downloaded = fs.statSync(dictPath() + '.part').size;
    } catch {
      /* not downloading */
    }
    return { books, job: { ...job, downloadedBytes: downloaded }, warm: warmStatus, llm: !!config.llm.baseUrl };
  });

  // Online-only: ask the tutor about a selection ("why is mangerait conjugated that way?").
  app.post('/ask', async (req, reply) => {
    const b = req.body as { book?: unknown; para?: unknown; selection?: unknown; sentence?: unknown; question?: unknown } | undefined;
    const text = (v: unknown, max: number) => (typeof v === 'string' && v.trim() && v.length <= max ? v.trim() : null);
    const question = text(b?.question, 500);
    const selection = text(b?.selection, 400);
    if (!Number.isInteger(b?.book) || !Number.isInteger(b?.para) || !question || !selection) {
      return reply.code(400).send({ error: 'book, para, selection and question are required' });
    }
    const row = paraText(db, b!.book as number, b!.para as number);
    const book = db.prepare('SELECT title, author FROM mod_french_books WHERE id = ?').get(b!.book as number) as { title: string; author: string } | undefined;
    if (!row || !book) return reply.code(404).send({ error: 'unknown passage' });
    const sentence = text(b?.sentence, 700) ?? segmentParagraph(row.text).find((s) => s.text.includes(selection))?.text ?? row.text.slice(0, 500);
    try {
      const answer = await chat(
        [
          {
            role: 'system',
            content:
              `You are a patient French tutor for an English-speaking intermediate learner reading "${book.title}" by ${book.author}. ` +
              'Answer the learner\'s question about the passage. Be concrete and concise (under 150 words), in English, with short French examples. ' +
              'For a verb form, give the infinitive, tense and mood, and why that form is used here. Plain text only: no markdown, no tables, short paragraphs.',
          },
          { role: 'user', content: `Paragraph: ${row.text.slice(0, 900)}\nSentence: ${sentence}\nSelected text: ${selection}\nQuestion: ${question}` },
        ],
        { temperature: 0.3, maxTokens: 700, model: config.french.model },
      );
      return { answer };
    } catch (e) {
      if (e instanceof LlmUnavailable) return reply.code(503).send({ error: e.message });
      throw e;
    }
  });

  // Online-only fallback for a paragraph whose translation wasn't ready when the lesson was built.
  app.post('/translate', async (req, reply) => {
    const b = req.body as { book?: unknown; para?: unknown } | undefined;
    if (!Number.isInteger(b?.book) || !Number.isInteger(b?.para)) return reply.code(400).send({ error: 'book and para required' });
    const bookId = b!.book as number;
    const idx = b!.para as number;
    await ensureTranslated(db, bookId, [idx]);
    const row = paraText(db, bookId, idx);
    const t = row && cachedTrans(db, bookId, idx, segmentParagraph(row.text));
    if (!t) return reply.code(503).send({ error: 'Translation unavailable right now.' });
    return { sents: t };
  });
}

export const french: ServerModule = {
  id: 'french',
  name: 'French reading',
  offline: true,
  schemaVersion: 2,
  createSchema,
  migrate,
  ingestEvents,
  planLesson,
  lessonStamp,
  routes,
};
