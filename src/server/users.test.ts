import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseUsers } from './users.ts';

test('users: mapping, list, db override', () => {
  const m = parseUsers('users:\n  Ron: { name: Ron R }\n  anna: {}\n  old: { db: /x/y.db }\n', '/data');
  assert.deepEqual(m.users.map((u) => u.id), ['ron', 'anna', 'old']);
  assert.equal(m.users[0].name, 'Ron R');
  assert.equal(m.users[1].dbPath, '/data/users/anna/monologue.db');
  assert.equal(m.users[2].dbPath, '/x/y.db');
  assert.equal(parseUsers('users: [a, b]', '/d').users.length, 2);
  assert.equal(parseUsers('header: X-User\nusers: [a]', '/d').header, 'x-user');
});

test('users: rejects unsafe or empty', () => {
  assert.throws(() => parseUsers('users: ["../evil"]', '/d'), /bad user id/);
  assert.throws(() => parseUsers('users: [a, A]', '/d'), /duplicate/);
  assert.throws(() => parseUsers('users: []', '/d'), /no users/);
  assert.throws(() => parseUsers('', '/d'));
});
