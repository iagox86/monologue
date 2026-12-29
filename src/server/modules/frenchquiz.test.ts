import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { french, importBook } from './french/index.ts';
import { frenchimprov } from './frenchimprov.ts';
import { buildCard, frenchquiz, planQuiz } from './frenchquiz.ts';
import { zipSync, strToU8 } from 'fflate';

function setup() {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE core_events (id TEXT PRIMARY KEY, module TEXT, type TEXT, ts INTEGER, feedback INTEGER DEFAULT 1, payload TEXT)');
  french.createSchema!(db);
  frenchimprov.createSchema!(db);
  frenchquiz.createSchema!(db);
  const bytes = zipSync({
    'META-INF/container.xml': strToU8('<container><rootfiles><rootfile full-path="c.opf"/></rootfiles></container>'),
    'c.opf': strToU8('<package><metadata><dc:title>Livre</dc:title><dc:creator>A</dc:creator></metadata><manifest><item id="a" href="a.html" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="a"/></spine></package>'),
    'a.html': strToU8('<html><body><h1>I</h1><p>L’abbé Birotteau fut surpris par une averse, et il courut. Le soir vint.</p></body></html>'),
  });
  const { id } = importBook(db, bytes);
  const start = (db.prepare('SELECT start_idx FROM mod_french_books WHERE id = ?').get(id) as { start_idx: number }).start_idx;
  db.prepare("INSERT INTO mod_french_dict (form, data, src) VALUES ('averse', ?, 'wikt')").run(JSON.stringify([{ p: 'noun', s: [{ g: 'downpour' }] }]));
  db.prepare('INSERT INTO mod_french_lookups (id, book_id, para, form, lemma, level, ts) VALUES (?,?,?,?,?,?,?)').run('l1', id, start + 1, 'averse', 'averse', 1, 1000);
  db.prepare('INSERT INTO mod_frenchimprov_corrections (id, ts, original, fixed, note, cats) VALUES (?,?,?,?,?,?)').run('c1', 2000, 'Je suis allé à le marché', 'Je suis allé au marché', 'à + le = au', 'contraction');
  db.prepare('INSERT INTO mod_french_questions (id, book_id, para, selection, question, answer, ts) VALUES (?,?,?,?,?,?,?)').run('q1', id, start + 1, 'fut surpris', 'Why “fut”?', 'Passé simple of être.', 3000);
  db.prepare("INSERT INTO core_events (id, module, type, ts, payload) VALUES ('a1','frenchimprov','aside',4000,?)").run(JSON.stringify({ question: 'How do I say “umbrella”?', answer: 'un parapluie' }));
  return db;
}

test('cards are built from lookups, corrections, questions and asides', () => {
  const db = setup();
  const lesson = planQuiz(db, 10_000, 10, () => 0.5);
  const kinds = lesson.cards.map((c) => c.kind).sort();
  assert.deepEqual(kinds, ['aside', 'fix', 'qa', 'word']);
  const word = lesson.cards.find((c) => c.kind === 'word')!;
  // Nothing else to compare meanings with, so the first step is picking the missing word from the paragraph's words.
  assert.equal(word.mode, 'choice');
  assert.ok(word.options!.includes('averse') && word.options!.length === 4);
  assert.match(word.front, /____/);
  assert.equal(word.answer, 'averse');
  assert.match(word.hint ?? '', /downpour/);
  const fix = lesson.cards.find((c) => c.kind === 'fix')!;
  assert.equal(fix.answer, 'Je suis allé au marché');
  assert.equal(lesson.stats.total, 4);
});

test('answers move cards through the schedule', () => {
  const db = setup();
  planQuiz(db, 10_000, 10);
  const ctx = { db, replan() {} };
  frenchquiz.ingestEvents!(ctx, [
    { id: 'e1', type: 'answer', v: 1, ts: 20_000, payload: { id: 'fix:c1', ok: true } },
    { id: 'e2', type: 'answer', v: 1, ts: 20_000, payload: { id: 'word:averse', ok: false } },
  ]);
  const row = (id: string) => db.prepare('SELECT box, attempts, errors, due_ts FROM mod_frenchquiz_cards WHERE id = ?').get(id) as { box: number; attempts: number; errors: number; due_ts: number };
  assert.equal(row('fix:c1').box, 1);
  assert.ok(row('fix:c1').due_ts > 20_000 + 80_000_000); // a day later
  assert.equal(row('word:averse').box, 0);
  assert.equal(row('word:averse').errors, 1);
  // The just-reviewed correct card isn't due now, so only the missed and unseen ones lead.
  const next = planQuiz(db, 30_000, 2);
  assert.ok(!next.cards.some((c) => c.id === 'fix:c1'));
});

test('an empty history gives an explanation, not a broken lesson', () => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE core_events (id TEXT PRIMARY KEY, module TEXT, type TEXT, ts INTEGER, feedback INTEGER DEFAULT 1, payload TEXT)');
  french.createSchema!(db);
  frenchimprov.createSchema!(db);
  frenchquiz.createSchema!(db);
  const l = planQuiz(db, 1, 10);
  assert.equal(l.cards.length, 0);
  assert.ok(l.empty);
});

test('a clause or sentence lookup becomes a translate-it card once its English is cached', () => {
  const db = setup();
  const b = db.prepare('SELECT id, start_idx FROM mod_french_books').get() as { id: number; start_idx: number };
  db.prepare('INSERT INTO mod_french_lookups (id, book_id, para, form, lemma, level, ts) VALUES (?,?,?,?,?,?,?)').run('l2', b.id, b.start_idx + 1, 'averse', null, 3, 5000);
  assert.ok(!planQuiz(db, 10_000, 10).cards.some((c) => c.kind === 'phrase')); // no English yet
  db.prepare('INSERT INTO mod_french_trans (book_id, idx, n, data, model, ts) VALUES (?,?,?,?,?,?)')
    .run(b.id, b.start_idx + 1, 2, JSON.stringify([{ en: 'Abbé Birotteau was caught in a downpour, and ran.', clauses: null }, { en: 'Evening came.', clauses: null }]), 'x', 1);
  const card = planQuiz(db, 10_000, 10).cards.find((c) => c.kind === 'phrase');
  assert.ok(card);
  assert.equal(card!.mode, 'reveal');
  assert.match(card!.answer, /downpour/);
});

test('words climb from choosing the meaning, to choosing the word, to typing it', () => {
  const db = setup();
  const book = (db.prepare('SELECT id, start_idx AS s FROM mod_french_books').get() as { id: number; s: number });
  [['surpris', 'surprised'], ['courut', 'ran'], ['soir', 'evening']].forEach(([f, g], i) => {
    db.prepare("INSERT INTO mod_french_dict (form, data, src) VALUES (?, ?, 'wikt')").run(f, JSON.stringify([{ p: 'word', s: [{ g }] }]));
    db.prepare('INSERT INTO mod_french_lookups (id, book_id, para, form, lemma, level, ts) VALUES (?,?,?,?,?,?,?)').run(`x${i}`, book.id, book.s + 1, f, f, 1, 500 + i);
  });
  const at = (box: number) => buildCard(db, 'word', 'averse', box, () => 0.5)!;
  const meaning = at(0);
  assert.equal(meaning.mode, 'choice');
  assert.match(meaning.front, /\[\[averse\]\]/);
  assert.equal(meaning.answer, 'downpour');
  assert.equal(meaning.options!.length, 4);
  assert.ok(meaning.options!.includes('downpour'));
  assert.equal(new Set(meaning.options).size, 4);
  const cloze = at(2);
  assert.equal(cloze.mode, 'choice');
  assert.match(cloze.front, /____/);
  assert.equal(cloze.answer, 'averse');
  assert.equal(at(4).mode, 'type');
});
