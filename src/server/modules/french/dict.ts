import fs from 'node:fs';
import readline from 'node:readline';
import type { DatabaseSync } from 'node:sqlite';

// Dictionary from the English Wiktionary's French section (kaikki.org JSONL). We keep only
// the word forms found in imported books, plus the lemmas those forms point to.

export interface RawSense {
  /** Gloss text; null for pure inflection senses. */
  g: string | null;
  /** Lemma this sense is an inflected form of. */
  f?: string;
  /** Description of the inflection ("first-person plural present indicative of manger"). */
  d?: string;
}
export interface RawEntry {
  p: string;
  s: RawSense[];
}

/** What the reader shows for one reading of a word. */
export interface Alt {
  pos: string;
  lemma: string;
  en: string;
  /** e.g. "1st-person plural present indicative" */
  form?: string;
}

/** Very frequent verbs: a matching inflection is the likeliest reading of a short ambiguous form. */
const COMMON_VERBS = new Set(['être', 'avoir', 'aller', 'faire', 'pouvoir', 'vouloir', 'savoir', 'dire', 'voir', 'venir', 'devoir', 'prendre']);

const MAX_ENTRIES = 6;
const MAX_SENSES = 4;

interface KaikkiEntry {
  word: string;
  pos?: string;
  lang_code?: string;
  senses?: { glosses?: string[]; form_of?: { word: string }[]; alt_of?: { word: string }[]; tags?: string[] }[];
}

export function compact(e: KaikkiEntry): RawEntry | null {
  if (e.lang_code && e.lang_code !== 'fr') return null;
  const s: RawSense[] = [];
  for (const sense of e.senses ?? []) {
    const glosses = sense.glosses ?? [];
    const lemma = sense.form_of?.[0]?.word ?? sense.alt_of?.[0]?.word;
    if (lemma) {
      s.push({ g: null, f: lemma, d: glosses.join(' ') });
    } else if (glosses.length) {
      s.push({ g: glosses.join(': ') });
    }
    if (s.length >= MAX_SENSES) break;
  }
  return s.length ? { p: e.pos ?? '', s } : null;
}

// The top-level headword is always followed by "lang": "French" (verified against all 404k lines of the
// kaikki dump); the first "word" on a line is NOT reliable because nested objects use that key too.
const WORD_RE = /"word": ?"((?:[^"\\]|\\.)*)", ?"lang": ?"French"/;

/** Stream a kaikki JSONL file, calling `onEntry` for lines whose headword passes `wanted`. */
async function scan(path: string, wanted: (w: string) => boolean, onEntry: (word: string, e: RawEntry) => void) {
  const rl = readline.createInterface({ input: fs.createReadStream(path, { encoding: 'utf8' }), crlfDelay: Infinity });
  for await (const line of rl) {
    const m = WORD_RE.exec(line);
    if (!m) continue;
    let word = m[1];
    if (word.includes('\\')) word = JSON.parse(`"${word}"`);
    if (!wanted(word)) continue;
    const e = compact(JSON.parse(line));
    if (e) onEntry(word, e);
  }
}

/** Fill mod_french_dict for `forms` (and their lemmas). Returns how many headwords were stored. */
export async function buildDict(db: DatabaseSync, path: string, forms: Set<string>): Promise<{ forms: number; lemmas: number }> {
  const found = new Map<string, RawEntry[]>();
  const add = (word: string, e: RawEntry) => {
    const list = found.get(word) ?? [];
    if (list.length < MAX_ENTRIES) list.push(e);
    found.set(word, list);
  };

  await scan(path, (w) => forms.has(w), add);
  const nForms = found.size;

  const lemmas = new Set<string>();
  for (const list of found.values()) for (const e of list) for (const s of e.s) if (s.f && !found.has(s.f)) lemmas.add(s.f);
  await scan(path, (w) => lemmas.has(w), add);

  const put = db.prepare("INSERT INTO mod_french_dict (form, data, src) VALUES (?, ?, 'wikt') ON CONFLICT (form) DO UPDATE SET data = excluded.data, src = 'wikt'");
  db.exec('BEGIN');
  try {
    for (const [word, list] of found) put.run(word, JSON.stringify(list));
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  return { forms: nForms, lemmas: found.size - nForms };
}

const FORM_ABBREV: [RegExp, string][] = [
  [/\bfirst-person\b/g, '1st-person'], [/\bsecond-person\b/g, '2nd-person'], [/\bthird-person\b/g, '3rd-person'],
  [/\bfirst\/third-person\b/g, '1st/3rd-person'],
];

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * "inflection of manger: first-person plural present indicative" -> "1st-person plural present indicative"
 * "feminine singular of beau" -> "feminine singular"
 */
export function describeForm(d: string | undefined, lemma: string): string | undefined {
  if (!d) return undefined;
  const L = esc(lemma);
  let s = d.trim();
  const infl = s.match(new RegExp(`^inflection of ${L}:?\\s*(.*)$`, 'i'));
  const tail = s.match(new RegExp(`^(.*?)\\s+of ${L}\\.?$`, 'i'));
  if (infl) s = infl[1];
  else if (tail) s = tail[1];
  for (const [re, to] of FORM_ABBREV) s = s.replace(re, to);
  return s.trim() || undefined;
}

/** Wiktionary glosses can run to paragraphs; the reader needs a quick, short hint. */
export function shorten(g: string, max = 50): string {
  let s = g.replace(/\s+/g, ' ').trim();
  if (s.length > max) s = s.replace(/\s*\([^)]*\)/g, ''); // drop parentheticals first
  if (s.length <= max) return s;
  const cut = Math.max(s.lastIndexOf(',', max), s.lastIndexOf(';', max));
  if (cut > 15) return s.slice(0, cut);
  const sp = s.lastIndexOf(' ', max - 1);
  return s.slice(0, sp > 15 ? sp : max - 1).trimEnd() + '…';
}

/** Up to ~90 characters of short glosses, always at least one. */
export function joinGlosses(glosses: string[]): string {
  const out: string[] = [];
  let len = 0;
  for (const g of glosses.map((x) => shorten(x))) {
    if (out.length && len + g.length > 90) break;
    out.push(g);
    len += g.length + 2;
  }
  return out.join('; ');
}

const glossOf = (entries: RawEntry[], pos?: string): string => {
  const pick = (list: RawEntry[]) => list.flatMap((e) => e.s.filter((x) => x.g).map((x) => x.g!)).slice(0, 4);
  const same = entries.filter((e) => e.p === pos);
  return joinGlosses(pick(same.length ? same : entries));
};

const load = (db: DatabaseSync, form: string): RawEntry[] | null => {
  const r = db.prepare('SELECT data FROM mod_french_dict WHERE form = ?').get(form) as { data: string } | undefined;
  return r ? (JSON.parse(r.data) as RawEntry[]) : null;
};

/** Look a lookup key up (exact, then lowercase / Capitalized) and resolve inflections to their lemmas. */
export function resolve(db: DatabaseSync, key: string, surface?: string): Alt[] | null {
  const cands = [...new Set([surface, key, key.toLowerCase(), key[0]?.toUpperCase() + key.slice(1)].filter((x): x is string => !!x))];
  const alts: Alt[] = [];
  for (const c of cands) {
    const entries = load(db, c);
    if (!entries) continue;
    for (const e of entries) {
      const fs = e.s.filter((x) => x.f);
      if (fs.length && fs.length === e.s.length) {
        const lemma = fs[0].f!;
        const le = load(db, lemma) ?? [];
        const en = glossOf(le, e.p);
        // Several inflection senses of the same lemma ("1st/3rd sg present", "2nd sg imperative"): join them.
        const forms = [...new Set(fs.filter((x) => x.f === lemma).map((x) => describeForm(x.d, lemma)).filter(Boolean))] as string[];
        alts.push({ pos: e.p, lemma, en: en || '(see lemma)', form: forms.slice(0, 2).join(' · ') || undefined });
      } else {
        const own = joinGlosses(e.s.filter((x) => x.g).map((x) => x.g!).slice(0, 4));
        const fo = fs[0];
        alts.push({ pos: e.p, lemma: c, en: own || glossOf(load(db, fo?.f ?? '') ?? [], e.p) || '(see lemma)', form: fo ? describeForm(fo.d, fo.f!) : undefined });
      }
    }
    if (alts.length) break; // the first spelling that matched wins
  }
  // In running text the usual reading of a short function word is the common verb's inflection
  // ("a", "est", "fut"), and letters/symbols are almost never meant. Stable sort, so everything else keeps file order.
  const rank = (a: Alt) => (a.pos === 'character' || a.pos === 'symbol' ? 9 : COMMON_VERBS.has(a.lemma) && a.form ? 0 : 1);
  alts.sort((a, b) => rank(a) - rank(b));
  const seen = new Set<string>();
  const uniq = alts.filter((a) => {
    const k = `${a.pos}|${a.lemma}|${a.en}`;
    return seen.has(k) ? false : (seen.add(k), true);
  });
  return uniq.length ? uniq.slice(0, 3) : null;
}
