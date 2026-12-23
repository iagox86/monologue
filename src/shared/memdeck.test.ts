import test from 'node:test';
import assert from 'node:assert/strict';
import { halfContents, DECK, N, RANKS, SUITS, acaanBottom, acaanNumber, buildQuestions, cardAt, expected, positionsOfRank, posOf } from './memdeck.ts';

test('deck is a permutation of all 52 cards', () => {
  const all = new Set(RANKS.flatMap((r) => SUITS.map((s) => r + s)));
  assert.equal(DECK.length, 52);
  assert.deepEqual(new Set(DECK), all);
});

test('well-known Mnemonica positions', () => {
  assert.equal(cardAt(1), '4C');
  assert.equal(cardAt(7), 'AS');
  assert.equal(cardAt(10), '2S');
  assert.equal(cardAt(52), '9D');
  assert.equal(posOf('AD'), 39);
  assert.equal(posOf('KS'), 31);
  assert.deepEqual(positionsOfRank('A'), [7, 39, 43, 51]);
});

// Ground truth: physically cut k cards from top to bottom, and see where X ends up.
const cutDeck = (k: number) => [...DECK.slice(k), ...DECK.slice(0, k)];

test('ACAAN bottom-card formula matches a physical cut, for every card and number', () => {
  for (let p = 1; p <= N; p++) {
    for (let n = 1; n <= N; n++) {
      const b = acaanBottom(p, n); // stack position of the card that must end up on the bottom
      const cut = cutDeck(b % N); // cutting b cards puts card b on the bottom
      assert.equal(cut[N - 1], cardAt(b));
      assert.equal(cut[n - 1], cardAt(p), `X at ${p} wanted at ${n}`);
    }
  }
});

test('ACAAN inverse agrees', () => {
  for (let p = 1; p <= N; p++) for (let n = 1; n <= N; n++) assert.equal(acaanNumber(p, acaanBottom(p, n)), n);
});

test('worked example: 2S at 17 needs JS on the bottom', () => {
  assert.equal(expected({ t: 'acaan', pos: posOf('2S'), n: 17 }), 'JS');
});

test('lesson builders', () => {
  assert.equal(buildQuestions('mixed').length, 104);
  assert.deepEqual(buildQuestions('inorder').map((q) => (q as { pos: number }).pos), Array.from({ length: 52 }, (_, i) => i + 1));
  assert.equal(new Set(buildQuestions('p2c').map((q) => (q as { pos: number }).pos)).size, 52);
  assert.equal(buildQuestions('quads').length, 5);
});

test('odd-card-out: each half shows 26 cards with exactly one intruder', () => {
  const qs = buildQuestions('swap');
  assert.equal(qs.length, 10);
  for (const q of qs) {
    if (q.t !== 'half') throw new Error('wrong type');
    const cards = halfContents(q);
    assert.equal(cards.length, 26);
    assert.equal(new Set(cards).size, 26);
    const own = (p: number) => (q.side === 'top' ? p <= 26 : p > 26);
    assert.deepEqual(cards.filter((p) => !own(p)), [q.pos]);
  }
  // the two questions of a round are the same swap seen from each half
  assert.equal((qs[0] as { pos: number }).pos, (qs[1] as { gone: number }).gone);
  assert.equal((qs[1] as { pos: number }).pos, (qs[0] as { gone: number }).gone);
});

test('neighbour questions: the card after / before, wrapping around the deck', () => {
  assert.equal(expected({ t: 'next', pos: 1 }), cardAt(2));
  assert.equal(expected({ t: 'prev', pos: 2 }), cardAt(1));
  assert.equal(expected({ t: 'next', pos: 52 }), cardAt(1));
  assert.equal(expected({ t: 'prev', pos: 1 }), cardAt(52));
  const qs = buildQuestions('neighbours');
  assert.equal(qs.length, 12);
  assert.equal(new Set(qs.map((q) => (q as { pos: number }).pos)).size, 12);
});
