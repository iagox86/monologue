import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { DONT_OVERCORRECT, MISREAD, SYSTEM, YES_AND, frenchimprov, parseTagged, parseTurn } from './frenchimprov.ts';

test('tagged lines survive quotes and bullets; first tag wins', () => {
  const t = parseTagged('- @verdict fix\n@fixed Il a dit « bonjour ».\n@note Use "dit" not "dis".\n@fixed ignored');
  assert.equal(t.get('fixed'), 'Il a dit « bonjour ».');
  assert.equal(t.get('note'), 'Use "dit" not "dis".');
});

test('a fix needs both the verdict and a corrected line', () => {
  const t = parseTurn('@verdict fix\n@fixed Je suis allé au marché.\n@cats tense, spelling\n@note Past participle.\n@reply Ah bon ?\n@gloss Really?');
  assert.deepEqual(t!.fix, { fixed: 'Je suis allé au marché.', note: 'Past participle.', cats: ['tense', 'spelling'] });
  assert.equal(t!.reply, 'Ah bon ?');
  assert.equal(parseTurn('@verdict ok\n@reply Super !\n@gloss Great!')!.fix, null);
  assert.equal(parseTurn('@verdict fix\n@reply Super !')!.fix, null); // "fix" without a fixed line is not actionable
  assert.equal(parseTurn('no tags here'), null);
});

test('corrections are logged; other events ignored', () => {
  const db = new DatabaseSync(':memory:');
  frenchimprov.createSchema!(db);
  frenchimprov.ingestEvents!({ db, replan() {} }, [
    { id: 'c1', type: 'correction', v: 1, ts: 1, payload: { original: 'je suis allé a le marché', fixed: 'je suis allé au marché', note: 'à + le = au', cats: ['preposition'] } },
    { id: 'c2', type: 'line', v: 1, ts: 2, payload: { ok: true } },
    { id: 'c3', type: 'correction', v: 1, ts: 3, payload: { original: 5 } },
  ]);
  const rows = db.prepare('SELECT original, fixed, cats FROM mod_frenchimprov_corrections').all() as Record<string, string>[];
  assert.equal(rows.length, 1);
  assert.equal(rows[0].cats, 'preposition');
});

test('the French improv prompt makes the partner accept every offer', () => {
  const sc = { character: 'a baker', partner: 'an inspector', location: 'a bakery', relationship: 'strangers', want: 'cake', setup: 'Dawn.' };
  const prompt = SYSTEM(sc, 'B1');
  assert.ok(prompt.includes(YES_AND));
  assert.match(prompt, /accent/);
  assert.match(prompt, /never say or imply that something was not said/i);
  assert.match(prompt, /a made-up fact is never a mistake/);
});

test('misunderstandings get a note; "none" and invented facts do not', () => {
  assert.equal(parseTurn('@verdict ok\n@misread I asked what you want to drink, not where you live.\n@reply Je voulais dire : que buvez-vous ?\n@gloss What do you drink?')!.misread, 'I asked what you want to drink, not where you live.');
  assert.equal(parseTurn('@verdict ok\n@misread none\n@reply Super !')!.misread, null);
  assert.equal(parseTurn('@verdict ok\n@reply Super !')!.misread, null);
  const prompt = SYSTEM({ character: 'a', partner: 'b', location: 'c', relationship: 'd', want: 'e', setup: 'f' }, 'B1');
  assert.ok(prompt.includes(MISREAD) && prompt.includes(YES_AND) && prompt.includes(DONT_OVERCORRECT));
  assert.match(MISREAD, /never for facts\s+they invent/);
});
