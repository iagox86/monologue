import { test } from 'node:test';
import assert from 'node:assert/strict';
import { userId } from './users.ts';

test('userId: plain names pass through, lowercased', () => {
  assert.equal(userId('ron'), 'ron');
  assert.equal(userId('  Ron_B-2 '), 'ron_b-2');
});

test('userId: unsafe characters are escaped, never a path', () => {
  for (const evil of ['../etc', '..', '.', 'a/b', 'a\\b', 'x\0y', '~', 'é@x.com']) {
    const id = userId(evil);
    assert.match(id, /^[a-z0-9_~-]+$/, evil);
    assert.ok(!id.includes('.') && !id.includes('/'), evil);
  }
  assert.equal(userId('a@b.c'), 'a~40b~2ec');
});

test('userId: distinct names stay distinct', () => {
  assert.notEqual(userId('a~40b'), userId('a@b'));
  assert.notEqual(userId('a.b'), userId('a_b'));
});
