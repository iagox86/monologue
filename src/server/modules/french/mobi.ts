import { parse } from 'node-html-parser';
import { extractBlocks, type BookPara, type ParsedBook } from './epub.ts';

/**
 * Minimal reader for unencrypted classic MOBI (PalmDOC) books: the common non-DRM .mobi/.azw3-less case.
 * Handles PalmDOC (LZ77) and uncompressed text; not DRM, not Huffman (HUFF/CDIC), not KF8-only files.
 */
export const isMobi = (d: Uint8Array) => d.length > 78 && Buffer.from(d.subarray(60, 68)).toString('latin1') === 'BOOKMOBI';

export function palmDecompress(src: Uint8Array): Buffer {
  const out: number[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i++];
    if (c === 0 || (c >= 9 && c <= 0x7f)) out.push(c);
    else if (c >= 1 && c <= 8) for (let k = 0; k < c && i < src.length; k++) out.push(src[i++]);
    else if (c >= 0xc0) out.push(0x20, c ^ 0x80);
    else {
      const w = ((c << 8) | src[i++]) & 0x3fff;
      const dist = w >> 3;
      const len = (w & 7) + 3;
      for (let k = 0; k < len; k++) out.push(out[out.length - dist]);
    }
  }
  return Buffer.from(out);
}

/** Drop the per-record trailing data (multibyte overlap, indexes) announced by the extra-data flags. */
export function trimTrailing(rec: Uint8Array, flags: number): Uint8Array {
  let end = rec.length;
  for (let bit = 15; bit >= 1; bit--) {
    if (!(flags & (1 << bit))) continue;
    let size = 0;
    let shift = 0;
    let p = end;
    while (p > 0) {
      const v = rec[--p];
      size |= (v & 0x7f) << shift;
      shift += 7;
      if (v & 0x80 || shift >= 28) break;
    }
    end -= size;
  }
  if (flags & 1) end -= (rec[end - 1] & 3) + 1;
  return rec.subarray(0, Math.max(0, end));
}

export function parseMobi(data: Uint8Array): ParsedBook {
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  if (!isMobi(data)) throw new Error('Not a MOBI file');
  const n = dv.getUint16(76);
  const off = (i: number) => (i < n ? dv.getUint32(78 + 8 * i) : data.length);
  const r0 = data.subarray(off(0), off(1));
  const h = new DataView(r0.buffer, r0.byteOffset, r0.byteLength);
  const compression = h.getUint16(0);
  const textRecords = h.getUint16(8);
  const encryption = h.getUint16(12);
  if (encryption !== 0) throw new Error('This MOBI is DRM-protected and cannot be imported');
  if (compression !== 1 && compression !== 2) throw new Error('Unsupported MOBI compression (only PalmDOC is supported); convert it to EPUB first');
  const headerLen = h.getUint32(20);
  const codepage = h.getUint32(28);
  const flags = headerLen >= 228 && r0.length >= 244 ? h.getUint16(242) : 0;
  const version = h.getUint32(36);
  if (version === 8 && !textRecords) throw new Error('KF8-only MOBI is not supported; convert it to EPUB first');

  const chunks: Buffer[] = [];
  for (let i = 1; i <= textRecords; i++) {
    const rec = trimTrailing(data.subarray(off(i), off(i + 1)), flags);
    chunks.push(compression === 2 ? palmDecompress(rec) : Buffer.from(rec));
  }
  const raw = Buffer.concat(chunks);
  const html = raw.toString(codepage === 65001 ? 'utf8' : 'latin1').replace(/\0/g, '');
  const text = codepage === 65001 ? html : decodeCp1252(raw);

  // Title / author: EXTH records 503 (updated title) and 100 (author), else the book's full name.
  let title = '';
  let author = '';
  if (r0.length > 132 && Buffer.from(r0.subarray(16 + headerLen, 20 + headerLen)).toString('latin1') === 'EXTH') {
    let p = 16 + headerLen;
    const count = h.getUint32(p + 8);
    p += 12;
    for (let k = 0; k < count && p + 8 <= r0.length; k++) {
      const type = h.getUint32(p);
      const len = h.getUint32(p + 4);
      const val = Buffer.from(r0.subarray(p + 8, p + len)).toString(codepage === 65001 ? 'utf8' : 'latin1');
      if (type === 503) title = val;
      else if (type === 100 && !author) author = val;
      p += len;
    }
  }
  if (!title) {
    const o = h.getUint32(84);
    const l = h.getUint32(88);
    title = Buffer.from(r0.subarray(o, o + l)).toString(codepage === 65001 ? 'utf8' : 'latin1');
  }

  // Old MOBI often uses <br> / <mbp:pagebreak/> rather than clean <p>; make those paragraph breaks.
  const prepared = text.replace(/<mbp:pagebreak\s*\/?>/gi, '</p><p>').replace(/(<br\s*\/?>\s*){2,}/gi, '</p><p>');
  const paras: BookPara[] = [];
  const root = parse(prepared, { comment: false });
  extractBlocks(root.querySelector('body') ?? root, paras);
  if (!paras.length) throw new Error('No text found in MOBI');
  return { title: title.trim() || 'Untitled', author: author.trim(), paras };
}

const CP1252: Record<number, string> = {
  0x80: '€', 0x82: '‚', 0x83: 'ƒ', 0x84: '„', 0x85: '…', 0x86: '†', 0x87: '‡', 0x88: 'ˆ', 0x89: '‰', 0x8a: 'Š', 0x8b: '‹',
  0x8c: 'Œ', 0x8e: 'Ž', 0x91: '‘', 0x92: '’', 0x93: '“', 0x94: '”', 0x95: '•', 0x96: '–', 0x97: '—', 0x98: '˜', 0x99: '™',
  0x9a: 'š', 0x9b: '›', 0x9c: 'œ', 0x9e: 'ž', 0x9f: 'Ÿ',
};
function decodeCp1252(b: Buffer): string {
  let s = '';
  for (const c of b) s += c >= 0x80 && c <= 0x9f ? (CP1252[c] ?? '') : String.fromCharCode(c);
  return s;
}
