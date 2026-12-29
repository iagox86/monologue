// French review cards, built on the server from what the learner looked up, asked, got wrong or asked about.

export type CardKind = 'word' | 'phrase' | 'qa' | 'fix' | 'aside';

export interface QuizCard {
  id: string;
  kind: CardKind;
  /** type: write the answer (checked automatically). choice: pick from `options`. reveal: think, flip, then say whether you knew it. */
  mode: 'type' | 'reveal' | 'choice';
  /** For choice cards: the answers to pick from (one of them is `answer`), already shuffled. */
  options?: string[];
  /** Where the prompt comes from, shown beneath it (e.g. the whole sentence around a clause). */
  context?: string;
  /** What to do, e.g. "Fill in the missing word". */
  task: string;
  /** The prompt text. For a cloze, the gap is "____"; [[word]] marks the word being asked about. */
  front: string;
  /** Extra help shown with the prompt (an English gloss). */
  hint?: string;
  answer: string;
  /** Shown after answering: the sentence in English, the tutor's note, where it came from. */
  extra?: string;
  /** True for a card never answered before. */
  fresh?: boolean;
}

export interface QuizLesson {
  cards: QuizCard[];
  /** Why there is nothing to review, when there isn't. */
  empty?: string;
  stats: { total: number; due: number; fresh: number };
}
