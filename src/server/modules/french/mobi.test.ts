import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isMobi, palmDecompress, parseMobi, trimTrailing } from './mobi.ts';

test('palmdoc: literals, space+char, back-references', () => {
  const lit = Buffer.from([0x68, 0x69]); // "hi"
  assert.equal(palmDecompress(lit).toString(), 'hi');
  assert.equal(palmDecompress(Buffer.from([0xc2 /* ' ' + 'B' */])).toString(), ' B');
  assert.equal(palmDecompress(Buffer.from([3, 0x61, 0x62, 0x63])).toString(), 'abc'); // 3 literal bytes
  // "abcabcabc": literals "abc", then copy 6 bytes from distance 3 (len = 6 -> field 3)
  const w = (3 << 3) | (6 - 3);
  const back = Buffer.from([3, 0x61, 0x62, 0x63, 0x80 | (w >> 8), w & 0xff]);
  assert.equal(palmDecompress(back).toString(), 'abcabcabc');
});

test('palmdoc: trailing multibyte overlap bytes are trimmed', () => {
  const rec = Buffer.from([0x61, 0x62, 0xc3, 0x01]); // 1 leftover byte after the text ("ab"), then count byte (low bits = 1 -> 2 bytes)
  assert.deepEqual([...trimTrailing(rec, 1)], [0x61, 0x62]);
  assert.deepEqual([...trimTrailing(rec, 0)], [...rec]);
});

/** A minimal single-record, uncompressed MOBI 6 file. */
function tinyMobi(html: string, name: string, encryption = 0): Uint8Array {
  const text = Buffer.from(html, 'latin1');
  const r0 = Buffer.alloc(16 + 232 + name.length);
  r0.writeUInt16BE(1, 0); // no compression
  r0.writeUInt32BE(text.length, 4);
  r0.writeUInt16BE(1, 8); // one text record
  r0.writeUInt16BE(encryption, 12);
  r0.write('MOBI', 16, 'latin1');
  r0.writeUInt32BE(232, 20); // header length
  r0.writeUInt32BE(1252, 28);
  r0.writeUInt32BE(6, 36);
  r0.writeUInt32BE(16 + 232, 84); // full name offset
  r0.writeUInt32BE(name.length, 88);
  r0.write(name, 16 + 232, 'latin1');
  const head = Buffer.alloc(78 + 16 + 2);
  head.write('BOOKMOBI', 60, 'latin1');
  head.writeUInt16BE(2, 76);
  head.writeUInt32BE(head.length, 78);
  head.writeUInt32BE(head.length + r0.length, 78 + 8);
  return new Uint8Array(Buffer.concat([head, r0, text]));
}

test('parseMobi: paragraphs, heading, title, accents (cp1252)', () => {
  const b = tinyMobi('<html><body><h1>Chapitre 1</h1><p>Il \xe9tait une fois.</p><p>Fin<mbp:pagebreak/>Suite</p></body></html>', 'Mon livre');
  assert.ok(isMobi(b));
  const book = parseMobi(b);
  assert.equal(book.title, 'Mon livre');
  assert.deepEqual(book.paras.map((p) => p.text), ['Chapitre 1', 'Il était une fois.', 'Fin', 'Suite']);
  assert.equal(book.paras[0].heading, true);
});

test('parseMobi: DRM is refused clearly', () => {
  assert.throws(() => parseMobi(tinyMobi('<p>x</p>', 'x', 2)), /DRM/);
  assert.equal(isMobi(new Uint8Array(200)), false);
});
