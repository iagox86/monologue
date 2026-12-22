import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { zipSync, strToU8 } from 'fflate';
import { DEFAULT_SETTINGS } from '../../../shared/types.ts';
import type { FrLessonData } from '../../../shared/french.ts';
import { french, importBook, planLesson, readableRange } from './index.ts';

const para = (n: number) => `<p>Au commencement de l’automne ${n}, l’abbé Birotteau fut surpris par une averse, et il courut. Le soir vint.</p>`;
function epub(paras: string, title = 'Auteur - Le livre') {
  return zipSync({
    'META-INF/container.xml': strToU8('<container><rootfiles><rootfile full-path="c.opf"/></rootfiles></container>'),
    'c.opf': strToU8(`<package><metadata><dc:title>${title}</dc:title><dc:creator>Auteur</dc:creator></metadata><manifest><item id="a" href="a.html" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="a"/></spine></package>`),
    'a.html': strToU8(`<html><body><p>Titre de couverture</p><p>Droits réservés</p><h1>CHAPITRE I</h1>${paras}<h2>Télécharger la suite</h2><p>www.exemple.com</p></body></html>`),
  });
}
const fresh = () => {
  const db = new DatabaseSync(':memory:');
  french.createSchema!(db);
  return db;
};
const ctx = (db: DatabaseSync) => ({ db, replan() {} });
const plan = (db: DatabaseSync) => planLesson({ db, day: '2026-01-01', now: 0, settings: DEFAULT_SETTINGS, replan() {} });

test('front matter and download boilerplate are skipped', () => {
  const r = readableRange([
    { text: 'Couverture', heading: false }, { text: 'CHAPITRE I', heading: true }, { text: 'texte', heading: false },
    { text: 'Télécharger la suite', heading: true },
  ]);
  assert.deepEqual(r, { start: 1, end: 3 });
});

test('without headings, a chapter-like opening line marks the start', () => {
  const t = (text: string) => ({ text, heading: false });
  const r = readableRange([t('Shining'), t('ISBN : 978-2'), t('PREMIÈRE PARTIE EN GUISE D’INTRODUCTION'), t('1 PREMIER ENTRETIEN'), t('Il était une fois, dans un hôtel très long, un homme qui écrivait beaucoup de choses.')]);
  assert.equal(r.start, 2);
});

test('importing is idempotent and the title drops the author prefix', () => {
  const db = fresh();
  const bytes = epub(para(1) + para(2));
  const a = importBook(db, bytes);
  assert.equal(a.existed, false);
  assert.equal(a.title, 'Le livre');
  assert.equal(importBook(db, bytes).id, a.id);
  const b = db.prepare('SELECT start_idx, end_idx FROM mod_french_books').get() as { start_idx: number; end_idx: number };
  assert.equal(b.start_idx, 2); // 'CHAPITRE I'
  assert.equal(b.end_idx, 5); // before 'Télécharger la suite'
});

test('no book / not prepared yet -> an empty lesson explaining why', async () => {
  const db = fresh();
  assert.equal(((await plan(db)).data as FrLessonData).empty, 'no-book');
  importBook(db, epub(para(1)));
  assert.equal(((await plan(db)).data as FrLessonData).empty, 'preparing');
});

test('a lesson has tokenized paragraphs, a glossary, and starts after the last completed paragraph', async () => {
  const db = fresh();
  const { id } = importBook(db, epub(Array.from({ length: 6 }, (_, i) => para(i)).join('')));
  db.prepare('UPDATE mod_french_books SET prepared = 1 WHERE id = ?').run(id);
  db.prepare("INSERT INTO mod_french_dict (form, data, src) VALUES ('abbé', ?, 'wikt'), ('averse', ?, 'wikt')").run(
    JSON.stringify([{ p: 'noun', s: [{ g: 'abbot' }] }]),
    JSON.stringify([{ p: 'noun', s: [{ g: 'shower' }] }]),
  );

  let d = (await plan(db)).data as FrLessonData;
  assert.equal(d.empty, undefined);
  assert.equal(d.paras[0].i, 2); // 0 cover, 1 rights are skipped; reading starts at the 'CHAPITRE I' heading
  assert.equal(d.paras[0].h, true);
  assert.equal(d.gloss['abbé'][0].en, 'abbot');
  assert.equal(d.gloss['averse'][0].en, 'shower');
  assert.equal(d.gloss['birotteau'], undefined); // unknown name; no LLM configured so no fallback
  // tokens reproduce the sentence text
  const p0 = d.paras[1];
  assert.match(p0.s[0].cl.map((c) => c.tk.map((t) => t.t).join('')).join(''), /^Au commencement/);
  assert.equal(p0.s[0].en, null); // no LLM -> translations absent, not fabricated

  // finishing paragraphs moves the start
  french.ingestEvents!(ctx(db), [{ id: 'e1', type: 'progress', v: 1, ts: 1, payload: { book: id, para: 4 } }]);
  d = (await plan(db)).data as FrLessonData;
  assert.equal(d.paras[0].i, 5);
  assert.deepEqual(d.before.map((p) => p.i), [3, 4]); // read-only context from the previous paragraphs
  // furthest never moves backwards
  french.ingestEvents!(ctx(db), [{ id: 'e2', type: 'progress', v: 1, ts: 2, payload: { book: id, para: 1 } }]);
  assert.equal((db.prepare('SELECT furthest FROM mod_french_state').get() as { furthest: number }).furthest, 4);
});

test('lookups are logged; malformed events are ignored', () => {
  const db = fresh();
  const { id } = importBook(db, epub(para(1)));
  french.ingestEvents!(ctx(db), [
    { id: 'l1', type: 'lookup', v: 1, ts: 5, payload: { book: id, para: 3, form: 'averse', lemma: 'averse', level: 2 } },
    { id: 'l2', type: 'lookup', v: 1, ts: 6, payload: { book: id, para: 3, form: 'x', level: 9 } },
    { id: 'l3', type: 'lookup', v: 1, ts: 7, payload: null },
  ]);
  const rows = db.prepare('SELECT form, level FROM mod_french_lookups').all() as { form: string; level: number }[];
  assert.deepEqual(rows.map((r) => [r.form, r.level]), [['averse', 2]]);
});

test('upgrading a v1 French schema keeps books and adds the questions table', () => {
  const db = new DatabaseSync(':memory:');
  db.exec("CREATE TABLE mod_french_books (id INTEGER PRIMARY KEY, title TEXT)");
  db.exec("INSERT INTO mod_french_books (id, title) VALUES (1, 'Le curé de Tours')");
  french.migrate!(db, 1);
  assert.equal((db.prepare('SELECT title FROM mod_french_books').get() as { title: string }).title, 'Le curé de Tours');
  assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'mod_french_questions'").get());
  french.migrate!(db, 2); // idempotent / no-op when already current
});

test('questions asked in the reader are stored with their answers', () => {
  const db = fresh();
  const { id } = importBook(db, epub(para(1)));
  french.ingestEvents!(ctx(db), [
    { id: 'q1', type: 'question', v: 1, ts: 9, payload: { book: id, para: 3, selection: 'mangerait', question: 'Why this form?', answer: 'Conditional.' } },
    { id: 'q2', type: 'question', v: 1, ts: 9, payload: { book: id, para: 3, selection: 'x' } },
  ]);
  const rows = db.prepare('SELECT selection, answer FROM mod_french_questions').all() as { selection: string; answer: string }[];
  assert.deepEqual(rows.map((r) => [r.selection, r.answer]), [['mangerait', 'Conditional.']]);
});
