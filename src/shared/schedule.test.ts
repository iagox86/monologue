import test from 'node:test';
import assert from 'node:assert/strict';
import { addDays } from './day.ts';
import { pickModule } from './schedule.ts';

const E = ['a', 'b', 'c'];

test('single ignores the enabled list', () => {
  assert.equal(pickModule('2026-01-01', 'single', E, 'x'), 'x');
});

test('rotate cycles a->b->c->a over consecutive days', () => {
  const seq = Array.from({ length: 6 }, (_, i) => pickModule(addDays('2026-01-01', i), 'rotate', E, ''));
  assert.deepEqual(seq.slice(0, 3).sort(), ['a', 'b', 'c']);
  assert.deepEqual(seq.slice(0, 3), seq.slice(3));
});

test('random is deterministic per day and stays in the pool', () => {
  for (let i = 0; i < 50; i++) {
    const d = addDays('2026-01-01', i);
    const m = pickModule(d, 'random', E, '');
    assert.equal(m, pickModule(d, 'random', E, ''));
    assert.ok(E.includes(m!));
  }
});

test('nothing enabled yields null', () => {
  assert.equal(pickModule('2026-01-01', 'rotate', [], ''), null);
});
