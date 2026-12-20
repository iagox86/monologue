import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { memdeck, planMix, DAILY_QUESTIONS } from './memdeck.ts';

const DAY = 86_400_000;
const now = Date.UTC(2026, 0, 10);
const fresh = () => {
  const db = new DatabaseSync(':memory:');
  memdeck.createSchema!(db);
  return db;
};
const ans = (id: string, ts: number, p: Record<string, unknown>) => ({ id, type: 'answer', v: 1, ts, payload: p });
const stat = (db: DatabaseSync, kind: string, key: number) =>
  db.prepare('SELECT * FROM mod_memdeck_stats WHERE kind = ? AND key = ?').get(kind, key) as Record<string, number> | undefined;

test('brand-new user gets a full mix of unseen items, capped introductions', () => {
  const db = fresh();
  const { questions, weak } = planMix(db, now, () => 0.5);
  assert.ok(questions.length >= DAILY_QUESTIONS);
  assert.equal(weak.length, 0);
});

test('a miss demotes to box 0 and makes the item due; success promotes and delays it', () => {
  const db = fresh();
  memdeck.ingestEvents!({ db, replan() {} }, [
    ans('1', now, { q: 'p2c', pos: 10, ok: true, ms: 2000 }),
    ans('2', now + 1, { q: 'p2c', pos: 10, ok: true, ms: 2000 }),
    ans('3', now + 2, { q: 'c2p', pos: 20, ok: false, ms: 3000, given: 21 }),
  ]);
  assert.equal(stat(db, 'p2c', 10)!.box, 2);
  assert.equal(stat(db, 'p2c', 10)!.due_ts, now + 1 + 2 * DAY);
  assert.equal(stat(db, 'c2p', 20)!.box, 0);
  assert.equal(stat(db, 'c2p', 20)!.errors, 1);
});

test('correct but slow, or with hints, does not promote', () => {
  const db = fresh();
  memdeck.ingestEvents!({ db, replan() {} }, [
    ans('1', now, { q: 'p2c', pos: 5, ok: true, ms: 30_000 }),
    ans('2', now, { q: 'p2c', pos: 6, ok: true, ms: 1000, hints: 1 }),
  ]);
  assert.equal(stat(db, 'p2c', 5)!.box, 1);
  assert.equal(stat(db, 'p2c', 6)!.box, 0); // a hinted answer is a miss
});

test('missed items are planned first, with their look-alike', () => {
  const db = fresh();
  memdeck.ingestEvents!({ db, replan() {} }, [ans('1', now - DAY, { q: 'c2p', pos: 20, ok: false, ms: 3000, given: 21 })]);
  const { questions, weak } = planMix(db, now, () => 0.5);
  const has = (pos: number) => questions.some((q) => q.t === 'c2p' && q.pos === pos);
  assert.ok(has(20));
  assert.ok(has(21), 'confused-with item is drilled too');
  assert.deepEqual(weak, [{ k: 'c2p', pos: 20 }]);
});

test('known, not-due items do not crowd out due work', () => {
  const db = fresh();
  const evs = [
    ans('k1', now, { q: 'p2c', pos: 7, ok: true, ms: 1000 }),
    ans('k2', now, { q: 'p2c', pos: 7, ok: true, ms: 1000 }), // box 2, not due for days
  ];
  for (let pos = 20; pos < 40; pos++) evs.push(ans('m' + pos, now - DAY, { q: 'c2p', pos, ok: false, ms: 2000, given: 1 }));
  memdeck.ingestEvents!({ db, replan() {} }, evs);
  const { questions } = planMix(db, now, () => 0.5);
  assert.ok(!questions.some((q) => q.t === 'p2c' && q.pos === 7));
  assert.equal(questions.filter((q) => q.t === 'c2p' && q.pos >= 20 && q.pos < 40).length, 20);
});

test('malformed events are ignored', () => {
  const db = fresh();
  memdeck.ingestEvents!({ db, replan() {} }, [
    ans('1', now, { q: 'p2c', pos: 99, ok: true }),
    ans('2', now, { q: 'zzz', ok: true }),
    ans('3', now, { q: 'p2c', pos: 3 }),
    { id: '4', type: 'answer', v: 1, ts: now, payload: null },
  ]);
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM mod_memdeck_stats').get() as { n: number }).n, 0);
});

test('missing the odd card out demotes that card; finding it promotes nothing', () => {
  const db = fresh();
  memdeck.ingestEvents!({ db, replan() {} }, [
    ans('h1', now, { q: 'half', pos: 30, ok: false, ms: 5000 }),
    ans('h2', now, { q: 'half', pos: 31, ok: true, ms: 1000 }),
  ]);
  assert.equal(stat(db, 'c2p', 30)!.box, 0);
  assert.equal(stat(db, 'c2p', 30)!.errors, 1);
  assert.equal(stat(db, 'c2p', 31), undefined);
});
