// French-aware segmentation: paragraph -> sentences -> clauses -> tokens.
// Tokens always concatenate back to the original text exactly (spaces and punctuation included).

export interface Tok {
  t: string;
  /** Dictionary lookup key (lowercase, elisions expanded); only on word tokens. */
  k?: string;
}
export interface Clause {
  text: string;
  tokens: Tok[];
}
export interface Sentence {
  text: string;
  clauses: Clause[];
}

/** l'abbé -> "l’" (key "le") + "abbé". */
const ELISION: Record<string, string> = {
  l: 'le', d: 'de', j: 'je', m: 'me', t: 'te', s: 'se', n: 'ne', c: 'ce', qu: 'que',
  jusqu: 'jusque', lorsqu: 'lorsque', puisqu: 'puisque', quoiqu: 'quoique', presqu: 'presque', quelqu: 'quelque',
};
const ELIDED = /^(\p{L}+)(['’])(\p{L}.*)$/u;

const wordSeg = new Intl.Segmenter('fr', { granularity: 'word' });
const sentSeg = new Intl.Segmenter('fr', { granularity: 'sentence' });

export const keyOf = (surface: string) => surface.normalize('NFC').toLowerCase();

/** Mid-sentence capitalised words (Tours, Saint-Gatien) keep their case so proper nouns resolve as names. */
const isCapitalised = (s: string) => /^\p{Lu}\p{Ll}/u.test(s);

export function tokenize(text: string): Tok[] {
  const out: Tok[] = [];
  let sawWord = false;
  for (const seg of wordSeg.segment(text)) {
    const s = seg.segment;
    if (!seg.isWordLike || !/\p{L}/u.test(s)) {
      out.push({ t: s });
      continue;
    }
    const m = s.match(ELIDED);
    const pre = m && ELISION[m[1].toLowerCase()];
    if (m && pre) {
      out.push({ t: m[1] + m[2], k: pre }, { t: m[3], k: keyOf(m[3]) });
    } else {
      out.push({ t: s, k: sawWord && isCapitalised(s) ? s.normalize('NFC') : keyOf(s) });
    }
    sawWord = true;
  }
  return out;
}

const CUT_AFTER = new Set([',', ';', ':', '—', '–', ')', '…']);
const wordCount = (toks: Tok[]) => toks.filter((t) => t.k).length;
const isSpace = (t: Tok) => !t.k && /^\s+$/.test(t.t);

export function splitClauses(tokens: Tok[]): Tok[][] {
  const parts: Tok[][] = [];
  let cur: Tok[] = [];
  let cutPending = false;
  for (const tok of tokens) {
    if (cutPending && !isSpace(tok)) {
      parts.push(cur);
      cur = [];
      cutPending = false;
    }
    cur.push(tok);
    if (!tok.k && CUT_AFTER.has(tok.t.trim())) cutPending = true;
  }
  if (cur.length) parts.push(cur);

  // Fold very short fragments into a neighbour so a "clause" is a useful unit.
  const merged: Tok[][] = [];
  for (const p of parts) {
    const prev = merged[merged.length - 1];
    if (prev && wordCount(prev) < 3) prev.push(...p);
    else merged.push([...p]);
  }
  if (merged.length > 1 && wordCount(merged[merged.length - 1]) < 3) {
    const last = merged.pop()!;
    merged[merged.length - 1].push(...last);
  }
  return merged;
}

export function segmentParagraph(text: string): Sentence[] {
  const sentences: Sentence[] = [];
  for (const s of sentSeg.segment(text)) {
    const st = s.segment.trim();
    if (!st) continue;
    const tokens = tokenize(st);
    const clauses = splitClauses(tokens).map((toks) => ({ text: toks.map((t) => t.t).join('').trim(), tokens: toks }));
    sentences.push({ text: st, clauses });
  }
  return sentences;
}
