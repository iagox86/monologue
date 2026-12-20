// Shape of a French reading lesson's `data` (server builds it, the client reader renders it).

export interface FrTok {
  t: string;
  /** Glossary key; present only on word tokens. */
  k?: string;
}
export interface FrClause {
  en: string | null;
  tk: FrTok[];
}
export interface FrSentence {
  en: string | null;
  cl: FrClause[];
}
export interface FrPara {
  /** Paragraph index in the book. */
  i: number;
  /** A heading. */
  h: boolean;
  s: FrSentence[];
}
export interface FrAlt {
  pos: string;
  lemma: string;
  en: string;
  form?: string;
}
export interface FrLessonData {
  /** Nothing to read yet. */
  empty?: 'no-book' | 'preparing' | 'finished' | 'caught-up';
  book?: { id: number; title: string; author: string };
  /** Earlier paragraphs, read-only context ("go back"). */
  before: FrPara[];
  /** Paragraphs to read, in order. The first `target` are the lesson; the rest are buffer for extra time. */
  paras: FrPara[];
  target: number;
  /** Paragraphs in the book's readable range. */
  total: number;
  gloss: Record<string, FrAlt[]>;
}
