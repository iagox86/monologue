import test from 'node:test';
import assert from 'node:assert/strict';
import { segmentParagraph } from './text.ts';
import { formatTranslationInput, parseTranslationReply } from './translate.ts';

const paras = [
  segmentParagraph('Il dit, « Bonjour, monsieur », puis il partit. Le soir vint.'),
  segmentParagraph('Fin.'),
];

test('input lists paragraphs, sentences and clauses with tags', () => {
  const t = formatTranslationInput(paras);
  assert.match(t, /^@p0\n@s0 Il dit/);
  assert.match(t, /\n@c0 /);
  assert.ok(t.includes('@p1\n@s0 Fin.'));
});

test('quotes in English dialogue are no problem', () => {
  const nc = paras[0][0].clauses.length;
  const reply = [
    '@p0',
    '@s0 He said, "Good morning, sir," and then he left.',
    ...Array.from({ length: nc }, (_, j) => `@c${j} part ${j} with "quotes"`),
    '@s1 The evening came.',
    ...paras[0][1].clauses.map((_, j) => `@c${j} evening ${j}`),
    '@p1', '@s0 The end.', '@c0 The end.',
  ].join('\n');
  const r = parseTranslationReply(reply, paras);
  assert.equal(r[0]![0].en, 'He said, "Good morning, sir," and then he left.');
  assert.equal(r[0]![0].clauses!.length, nc);
  assert.equal(r[0]![0].clauses![1], 'part 1 with "quotes"');
  assert.equal(r[1]![0].en, 'The end.');
});

test('a paragraph the model skipped is null; wrong clause count keeps the sentence only', () => {
  const reply = ['@p0', '@s0 One.', '@c0 only one clause', '@s1 Two.'].join('\n');
  const r = parseTranslationReply(reply, paras);
  assert.equal(r[1], null);
  assert.equal(r[0]![0].en, 'One.');
  assert.equal(paras[0][0].clauses.length > 1, true);
  assert.equal(r[0]![0].clauses, null);
});

test('tolerates bullets and indentation', () => {
  const r = parseTranslationReply('  - @p1\n  - @s0 The end.\n@c0 end', paras);
  assert.equal(r[1]![0].en, 'The end.');
});
