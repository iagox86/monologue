import test from 'node:test';
import assert from 'node:assert/strict';
import { addDays } from './day.ts';
import { computeStreak } from './streak.ts';

const G = 600;
const run = (start: string, n: number, sec = G) =>
  Object.fromEntries(Array.from({ length: n }, (_, i) => [addDays(start, i), sec]));

test('consecutive days build a streak, today included', () => {
  const r = computeStreak(run('2026-01-01', 3), G, '2026-01-03');
  assert.equal(r.streak, 3);
  assert.equal(r.goalMetToday, true);
});

test('today unfinished does not break the streak', () => {
  const r = computeStreak(run('2026-01-01', 3), G, '2026-01-04');
  assert.equal(r.streak, 3);
  assert.equal(r.goalMetToday, false);
});

test('a missed day resets it', () => {
  const r = computeStreak({ ...run('2026-01-01', 3), ...run('2026-01-05', 1) }, G, '2026-01-05');
  assert.equal(r.streak, 1);
  assert.equal(r.best, 3);
});

test('below goal does not count', () => {
  assert.equal(computeStreak(run('2026-01-01', 2, G - 1), G, '2026-01-02').streak, 0);
});

test('freeze earned at 30, saves one miss without counting it', () => {
  const days = { ...run('2026-01-01', 30), ...run('2026-02-01', 2) }; // Jan 31 missed
  const r = computeStreak(days, G, '2026-02-02');
  assert.equal(r.streak, 32);
  assert.deepEqual(r.freezeUsedOn, ['2026-01-31']);
  assert.equal(r.freezeHeld, false);
  assert.equal(r.daysToFreeze, 28);
});

test('second miss with no freeze breaks; no new freeze until 30 more days', () => {
  const days = { ...run('2026-01-01', 30), ...run('2026-02-01', 1), ...run('2026-02-05', 1) };
  const r = computeStreak(days, G, '2026-02-05');
  assert.equal(r.streak, 1); // Jan 31 used the freeze; Feb 2-4 missed -> reset
});

test('freeze held but unused is kept', () => {
  const r = computeStreak(run('2026-01-01', 30), G, '2026-01-30');
  assert.equal(r.freezeHeld, true);
  assert.equal(r.daysToFreeze, 0);
});

test('next freeze takes 30 more days after the first is used', () => {
  const days = { ...run('2026-01-01', 30), ...run('2026-02-01', 30) }; // Jan 31 gap uses freeze
  const r = computeStreak(days, G, '2026-03-02');
  assert.equal(r.streak, 60);
  assert.equal(r.freezeHeld, true);
});
