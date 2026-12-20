import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { buildDict, describeForm, resolve, shorten } from './dict.ts';

const lines = [
  { pos: 'verb', word: 'manger', lang: 'French', lang_code: 'fr', senses: [{ glosses: ['to eat'] }, { glosses: ['to consume'] }] },
  { pos: 'verb', word: 'mangeons', lang: 'French', lang_code: 'fr', senses: [{ glosses: ['inflection of manger:', 'first-person plural present indicative'], form_of: [{ word: 'manger' }] }] },
  { pos: 'noun', word: 'livre', lang: 'French', lang_code: 'fr', senses: [{ glosses: ['book'] }] },
  { pos: 'verb', word: 'livre', lang: 'French', lang_code: 'fr', senses: [{ glosses: ['inflection of livrer:', 'first/third-person singular present indicative'], form_of: [{ word: 'livrer' }] }] },
  { pos: 'verb', word: 'livrer', lang: 'French', lang_code: 'fr', senses: [{ glosses: ['to deliver'] }] },
  { pos: 'name', word: 'Tours', lang: 'French', lang_code: 'fr', senses: [{ glosses: ['a city in France'] }] },
  { pos: 'character', word: 'a', lang: 'French', lang_code: 'fr', senses: [{ glosses: ['The first letter'] }] },
  { pos: 'verb', word: 'a', lang: 'French', lang_code: 'fr', senses: [{ glosses: ['inflection of avoir:', 'third-person singular present indicative'], form_of: [{ word: 'avoir' }] }] },
  { pos: 'verb', word: 'avoir', lang: 'French', lang_code: 'fr', senses: [{ glosses: ['to have'] }] },
  { pos: 'noun', word: 'unrelated', lang: 'French', lang_code: 'fr', senses: [{ glosses: ['nope'] }] },
  { pos: 'noun', word: 'chat', lang: 'English', lang_code: 'en', senses: [{ glosses: ['wrong language'] }] },
];

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dict-'));
  const file = path.join(dir, 'k.jsonl');
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE mod_french_dict (form TEXT PRIMARY KEY, data TEXT NOT NULL, src TEXT NOT NULL)');
  return { db, file };
}

test('keeps only wanted forms plus their lemmas, and resolves inflections', async () => {
  const { db, file } = setup();
  const r = await buildDict(db, file, new Set(['mangeons', 'livre', 'Tours', 'chat']));
  assert.deepEqual(r, { forms: 3, lemmas: 2 }); // 'chat' is English only; manger + livrer pulled in as lemmas
  const n = (db.prepare('SELECT COUNT(*) AS n FROM mod_french_dict').get() as { n: number }).n;
  assert.equal(n, 5);

  assert.deepEqual(resolve(db, 'mangeons'), [{ pos: 'verb', lemma: 'manger', en: 'to eat; to consume', form: '1st-person plural present indicative' }]);
  const livre = resolve(db, 'livre')!;
  assert.equal(livre.length, 2);
  assert.equal(livre[0].en, 'book');
  assert.equal(livre[1].lemma, 'livrer');
  assert.equal(livre[1].en, 'to deliver');
  assert.equal(resolve(db, 'tours')![0].en, 'a city in France'); // lowercase key finds the capitalized headword
  assert.equal(resolve(db, 'inconnu'), null);
});

test('form descriptions are tidied', () => {
  assert.equal(describeForm('inflection of manger: first-person plural present indicative', 'manger'), '1st-person plural present indicative');
  assert.equal(describeForm('feminine singular of beau', 'beau'), 'feminine singular');
});

function resolveLongCheck() { return shorten('x'.repeat(30) + ' ' + 'y'.repeat(40)).endsWith('…'); }

test('long glosses are shortened to a quick hint', () => {
  const long = 'an abbot, the head of an abbey; a low-ranking member of the Roman Catholic clergy in France who is not a priest';
  assert.ok(shorten(long).length <= 50);
  assert.equal(shorten('to eat'), 'to eat');
  assert.equal(shorten('to surprise (to catch someone off guard in an unexpected way and so on and on)'), 'to surprise');
  assert.equal(resolveLongCheck(), true);
});

test('common verb inflections outrank letters and obscure readings for short words', async () => {
  const { db, file } = setup();
  await buildDict(db, file, new Set(['a']));
  const alts = resolve(db, 'a')!;
  assert.equal(alts[0].lemma, 'avoir');
  assert.equal(alts[alts.length - 1].pos, 'character');
});
