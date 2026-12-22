import { unzipSync, strFromU8 } from 'fflate';
import { parse, HTMLElement, TextNode, type Node } from 'node-html-parser';

export interface BookPara {
  text: string;
  heading: boolean;
}
export interface ParsedBook {
  title: string;
  author: string;
  paras: BookPara[];
}

const BLOCK = new Set([
  'p', 'div', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'ul', 'ol', 'section', 'blockquote', 'table', 'tr', 'td',
  'th', 'pre', 'hr', 'aside', 'figure', 'figcaption', 'nav', 'header', 'footer', 'article', 'dd', 'dt', 'dl', 'body', 'html',
]);
const SKIP = new Set(['script', 'style', 'head', 'svg', 'img', 'nav']);

const norm = (s: string) =>
  s
    .replace(/[\u00a0\u202f\u2009]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

/** Walk an XHTML document, emitting one entry per block of text. Inline markup (spans, <em>…) is flattened. */
export function extractBlocks(root: Node, out: BookPara[]) {
  let buf = '';
  const flush = (heading = false) => {
    const t = norm(buf);
    buf = '';
    if (t) out.push({ text: t, heading });
  };
  const visit = (n: Node) => {
    if (n instanceof TextNode) {
      buf += n.text;
      return;
    }
    if (!(n instanceof HTMLElement)) return;
    const tag = n.rawTagName?.toLowerCase() ?? '';
    if (SKIP.has(tag)) return;
    if (tag === 'br') {
      buf += ' ';
      return;
    }
    if (!BLOCK.has(tag)) {
      n.childNodes.forEach(visit); // inline: stays part of the current run
      return;
    }
    flush();
    // A block whose children are all inline is one paragraph; otherwise recurse.
    if (/^h[1-6]$/.test(tag) || tag === 'p') {
      n.childNodes.forEach(visit);
      flush(/^h[1-6]$/.test(tag));
    } else {
      n.childNodes.forEach(visit);
      flush();
    }
  };
  visit(root);
  flush();
}

const dir = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/') + 1) : '');
function resolvePath(base: string, href: string): string {
  const parts = (base + decodeURIComponent(href.split('#')[0])).split('/');
  const out: string[] = [];
  for (const p of parts) {
    if (p === '..') out.pop();
    else if (p && p !== '.') out.push(p);
  }
  return out.join('/');
}

const meta = (xml: string, tag: string) => {
  const m = xml.match(new RegExp(`<dc:${tag}[^>]*>([\\s\\S]*?)</dc:${tag}>`, 'i'));
  return m ? norm(m[1].replace(/<[^>]+>/g, '')) : '';
};

export function parseEpub(data: Uint8Array): ParsedBook {
  const files = unzipSync(data);
  const read = (p: string) => (files[p] ? strFromU8(files[p]) : undefined);

  const container = read('META-INF/container.xml');
  const opfPath = container?.match(/full-path="([^"]+)"/)?.[1];
  if (!opfPath) throw new Error('Not an epub: no META-INF/container.xml rootfile');
  const opf = read(opfPath);
  if (!opf) throw new Error(`Missing package document ${opfPath}`);
  const base = dir(opfPath);

  const doc = parse(opf);
  const manifest = new Map<string, { href: string; type: string }>();
  for (const it of doc.querySelectorAll('item')) {
    manifest.set(it.getAttribute('id') ?? '', { href: it.getAttribute('href') ?? '', type: it.getAttribute('media-type') ?? '' });
  }
  const spine = doc.querySelectorAll('itemref').map((r) => r.getAttribute('idref') ?? '');
  const paras: BookPara[] = [];
  for (const id of spine) {
    const item = manifest.get(id);
    if (!item || !/x?html/.test(item.type)) continue;
    const html = read(resolvePath(base, item.href));
    if (!html) continue;
    extractBlocks(parse(html, { comment: false }).querySelector('body') ?? parse(html), paras);
  }
  if (!paras.length) throw new Error('No text found in epub');
  return { title: meta(opf, 'title') || 'Untitled', author: meta(opf, 'creator'), paras };
}
