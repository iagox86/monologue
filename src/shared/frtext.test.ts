import test from 'node:test';
import assert from 'node:assert/strict';
import { diffWords, sameFrench } from './frtext.ts';

test('forgiving about case, spacing, apostrophes, guillemets and final punctuation', () => {
  assert.ok(sameFrench("Je suis allé à l’école.", "je suis allé à l'école"));
  assert.ok(sameFrench('« Bonjour , monsieur ! »', 'Bonjour, monsieur'));
  assert.ok(sameFrench('Il  a\u00a0dit : oui', 'il a dit: oui'));
});

test('strict about accents and letters', () => {
  assert.ok(!sameFrench('Je suis alle a lecole', 'Je suis allé à l’école'));
  assert.ok(!sameFrench('Il a mangé', 'Il a mangée'));
});

test('diff marks the words that were typed right', () => {
  const d = diffWords('je suis alle a lecole', 'Je suis allé à l’école');
  assert.deepEqual(d.map((x) => x.ok), [true, true, false, false, false]);
  assert.ok(diffWords('Bonjour monsieur', 'Bonjour monsieur').every((x) => x.ok));
});
