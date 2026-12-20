import test from 'node:test';
import assert from 'node:assert/strict';
import { zipSync, strToU8 } from 'fflate';
import { parseEpub } from './epub.ts';

function makeEpub(chapter: string) {
  return zipSync({
    mimetype: strToU8('application/epub+zip'),
    'META-INF/container.xml': strToU8('<container><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>'),
    'OEBPS/content.opf': strToU8(`<package><metadata><dc:title>Le curé</dc:title><dc:creator>Balzac</dc:creator></metadata>
      <manifest><item id="c1" href="text/c1.html" media-type="application/xhtml+xml"/><item id="css" href="s.css" media-type="text/css"/></manifest>
      <spine><itemref idref="c1"/></spine></package>`),
    'OEBPS/text/c1.html': strToU8(chapter),
  });
}

test('extracts metadata, headings and paragraphs; flattens inline markup', () => {
  const book = parseEpub(
    makeEpub(`<html><body><h2>LE CURÉ</h2>
      <div class="br">A DAVID.<br/>La durée<div class="x">DE BALZAC.</div></div>
      <p>Au <span class="sc">commencement</span> de l’automne, <i>l’abbé</i> fut surpris&#160;!</p>
      <p>  </p><p>Deuxième
        paragraphe.</p></body></html>`),
  );
  assert.equal(book.title, 'Le curé');
  assert.equal(book.author, 'Balzac');
  assert.deepEqual(
    book.paras.map((p) => [p.text, p.heading]),
    [
      ['LE CURÉ', true],
      ['A DAVID. La durée', false],
      ['DE BALZAC.', false],
      ['Au commencement de l’automne, l’abbé fut surpris !', false],
      ['Deuxième paragraphe.', false],
    ],
  );
});

test('rejects things that are not epubs', () => {
  assert.throws(() => parseEpub(zipSync({ 'a.txt': strToU8('hi') })), /Not an epub/);
});
