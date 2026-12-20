import test from 'node:test';
import assert from 'node:assert/strict';
import { segmentParagraph, tokenize } from './text.ts';

test('elisions split and map to full words; hyphens separate', () => {
  const t = tokenize('L’abbé dit-il qu’aujourd’hui');
  assert.deepEqual(t.filter((x) => x.k).map((x) => [x.t, x.k]), [
    ['L’', 'le'], ['abbé', 'abbé'], ['dit', 'dit'], ['il', 'il'], ['qu’', 'que'], ['aujourd’hui', 'aujourd’hui'],
  ]);
});

test('tokens reproduce the text exactly', () => {
  const text = 'Il traversait donc, aussi promptement que son embonpoint pouvait le lui permettre, la place « déserte » ; puis il rentra.';
  for (const s of segmentParagraph(text)) {
    assert.equal(s.clauses.map((c) => c.tokens.map((t) => t.t).join('')).join(''), s.text);
  }
});

test('sentences and clauses', () => {
  const s = segmentParagraph(
    'Au commencement de l’automne de l’année 1826, l’abbé Birotteau fut surpris par une averse. Il courut, mais trop tard.',
  );
  assert.equal(s.length, 2);
  assert.ok(s[0].clauses.length >= 2);
  assert.match(s[0].clauses[0].text, /^Au commencement.*1826,$/);
  // fragments under 3 words are folded into a neighbour
  assert.ok(s[1].clauses.every((c) => c.tokens.filter((t) => t.k).length >= 3) || s[1].clauses.length === 1);
});

test('numbers are not lookup words', () => {
  assert.equal(tokenize('en 1826').filter((t) => t.k).length, 1);
});

test('mid-sentence capitals keep case (proper nouns); sentence-initial words are lowercased', () => {
  const keys = (s: string) => tokenize(s).filter((t) => t.k).map((t) => t.k);
  assert.deepEqual(keys('Tours est loin.'), ['tours', 'est', 'loin']);
  assert.deepEqual(keys('Il part à Tours'), ['il', 'part', 'à', 'Tours']);
});
