import { chat } from '../../llm.ts';
import type { Sentence } from './text.ts';

export interface SentTrans {
  /** English for the whole sentence. */
  en: string;
  /** English per clause, aligned with the sentence's clauses; null if the model's answer didn't line up. */
  clauses: string[] | null;
}

const SYSTEM =
  'You are a precise French-to-English literary translator helping a learner read a 19th-century novel. ' +
  'Follow the requested line format exactly and add no commentary.';

/**
 * Plain tagged lines instead of JSON: English dialogue is full of double quotes, which models routinely
 * fail to escape inside JSON strings. Format (input and output):
 *   @p0            paragraph 0
 *   @s0 <text>     sentence 0 of that paragraph
 *   @c0 <text>     clause 0 of the sentence above (one per clause, in order)
 */
export function formatTranslationInput(paras: Sentence[][]): string {
  const lines: string[] = [];
  paras.forEach((sentences, p) => {
    lines.push(`@p${p}`);
    sentences.forEach((s, i) => {
      lines.push(`@s${i} ${s.text.replace(/\s+/g, ' ')}`);
      s.clauses.forEach((c, j) => lines.push(`@c${j} ${c.text.replace(/\s+/g, ' ')}`));
    });
  });
  return lines.join('\n');
}

/** Parse the tagged-line reply into per-paragraph, per-sentence results (null where it doesn't line up). */
export function parseTranslationReply(reply: string, paras: Sentence[][]): (SentTrans[] | null)[] {
  const got = new Map<number, Map<number, { en: string; clauses: Map<number, string> }>>();
  let p = -1;
  let s = -1;
  for (const raw of reply.split(/\r?\n/)) {
    const m = raw.trim().match(/^[-*\s]*@([psc])(\d+)\s*(.*)$/);
    if (!m) continue;
    const n = Number(m[2]);
    const text = m[3].trim();
    if (m[1] === 'p') {
      p = n;
      s = -1;
      if (!got.has(p)) got.set(p, new Map());
    } else if (m[1] === 's' && p >= 0) {
      s = n;
      got.get(p)!.set(s, { en: text, clauses: new Map() });
    } else if (m[1] === 'c' && p >= 0 && s >= 0) {
      got.get(p)!.get(s)?.clauses.set(n, text);
    }
  }
  return paras.map((sentences, pi) => {
    const gp = got.get(pi);
    if (!gp) return null;
    const out: SentTrans[] = [];
    for (let si = 0; si < sentences.length; si++) {
      const gs = gp.get(si);
      if (!gs?.en) return null;
      const n = sentences[si].clauses.length;
      const cl = Array.from({ length: n }, (_, j) => gs.clauses.get(j) ?? '');
      out.push({ en: gs.en, clauses: cl.every(Boolean) ? cl : null });
    }
    return out;
  });
}

/**
 * Translate several paragraphs in one call (the model has a large fixed cost per request).
 * Returns one entry per paragraph, null where the model's answer was missing or didn't line up.
 * Throws only if the call itself fails or the reply contains nothing usable.
 */
export async function translateParagraphs(paras: Sentence[][], model?: string): Promise<(SentTrans[] | null)[]> {
  const words = paras.flat().reduce((n, s) => n + s.text.split(/\s+/).length, 0);
  const user =
    'Translate the French below into English, keeping the exact line structure. Lines starting @p mark paragraphs, ' +
    '@s a sentence, @c a clause of the sentence above it. Reply with the same lines, each tag followed by the English ' +
    'translation: for @s the natural English of the whole sentence; for each @c the English of just that clause as ' +
    'it works in context (it may read as a fragment). Keep every tag, in order, one line each, with no extra ' +
    'commentary, no merging or skipping.\n\n' + formatTranslationInput(paras);
  const text = await chat([{ role: 'system', content: SYSTEM }, { role: 'user', content: user }], {
    temperature: 0.2,
    maxTokens: Math.min(7000, 500 + words * 6),
    model,
  });
  const results = parseTranslationReply(text, paras);
  if (results.every((r) => r === null)) throw new Error(`no usable translation; reply began: ${JSON.stringify(text.slice(0, 160))}`);
  return results;
}

export interface WordGloss {
  en: string;
  pos?: string;
}

/** Fallback for words missing from the dictionary (names, old spellings): short glosses in context. */
export async function glossWords(items: { word: string; sentence: string }[], model?: string): Promise<Record<string, WordGloss>> {
  const user =
    'These French words come from a 19th-century novel and are missing from my dictionary (they may be proper ' +
    'names or old spellings). For each, reply with ONE line: word | part of speech | very short English gloss ' +
    '(max 8 words). For a person or place name, write "proper name" as the part of speech and say what it is if the ' +
    'sentence makes it clear. No other text.\n\n' + items.map((i) => `${i.word} — ${i.sentence.slice(0, 200)}`).join('\n');
  const text = await chat([{ role: 'system', content: SYSTEM.replace('Reply with ONLY valid JSON, no commentary.', 'Follow the requested line format exactly.') }, { role: 'user', content: user }], {
    temperature: 0.2,
    maxTokens: 300 + items.length * 40,
    model,
  });
  const out: Record<string, WordGloss> = {};
  const wanted = new Map(items.map((i) => [i.word.toLowerCase(), i.word]));
  for (const line of text.split(/\r?\n/)) {
    const parts = line.replace(/^[-*\s]+/, '').split('|').map((x) => x.trim());
    if (parts.length < 3) continue;
    const word = wanted.get(parts[0].toLowerCase());
    if (word && parts[2]) out[word] = { en: parts.slice(2).join(' | '), pos: parts[1] || undefined };
  }
  return out;
}
