// Mnemonica stack (Juan Tamariz). Positions are 1-based from the top.
export const DECK = [
  '4C', '2H', '7D', '3C', '4H', '6D', 'AS', '5H', '9S', '2S', 'QH', '3D', 'QC',
  '8H', '6S', '5S', '9H', 'KC', '2D', 'JH', '3S', '8S', '6H', '10C', '5D', 'KD',
  '2C', '3H', '8D', '5C', 'KS', 'JD', '8C', '10S', 'KH', 'JC', '7S', '10H', 'AD',
  '4S', '7H', '4D', 'AC', '9C', 'JS', 'QD', '7C', 'QS', '10D', '6C', 'AH', '9D',
] as const;

export const N = 52;
export const RANKS = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'] as const;
export const SUITS = ['S', 'D', 'H', 'C'] as const;
export const SUIT_SYMBOL: Record<string, string> = { C: '♣', D: '♦', H: '♥', S: '♠' };
export const RANK_NAME: Record<string, string> = {
  A: 'Aces', J: 'Jacks', Q: 'Queens', K: 'Kings', '10': 'Tens',
  '2': 'Twos', '3': 'Threes', '4': 'Fours', '5': 'Fives', '6': 'Sixes', '7': 'Sevens', '8': 'Eights', '9': 'Nines',
};

export const cardAt = (pos: number): string => DECK[pos - 1];
export const posOf = (card: string): number => DECK.indexOf(card as (typeof DECK)[number]) + 1;
export const rankOf = (card: string) => card.slice(0, -1);
export const suitOf = (card: string) => card.slice(-1);
export const fmtCard = (card: string) => rankOf(card) + SUIT_SYMBOL[suitOf(card)];
export const isRed = (card: string) => suitOf(card) === 'D' || suitOf(card) === 'H';
export const positionsOfRank = (rank: string): number[] =>
  DECK.map((c, i) => (rankOf(c) === rank ? i + 1 : 0)).filter(Boolean);

const wrap = (x: number) => ((((x - 1) % N) + N) % N) + 1; // into 1..52

/**
 * ACAAN: the spectator names card X (stack position p) and number n. Cutting k cards from
 * the top to the bottom puts the stack's card k on the bottom and moves X to position
 * p - k (mod 52). We need p - k = n, so the bottom card must be the one at k = p - n.
 */
export const acaanBottom = (p: number, n: number): number => wrap(p - n);
/** Inverse: with the card at stack position b on the bottom, X (position p) lands at number p - b. */
export const acaanNumber = (p: number, b: number): number => wrap(p - b);

export type Question =
  | { t: 'p2c'; pos: number } // position -> card
  | { t: 'c2p'; pos: number } // card (at pos) -> position
  | { t: 'next'; pos: number } // the card just after X (at pos), wrapping 52 -> 1
  | { t: 'prev'; pos: number } // the card just before X (at pos), wrapping 1 -> 52
  | { t: 'quad'; rank: string } // positions of all four cards of a rank
  | { t: 'acaan'; pos: number; n: number } // X (at pos) wanted at n -> bottom card
  | { t: 'acaann'; pos: number; bottom: number } // X (at pos), bottom card at `bottom` -> n
  // Odd card out: one half of the stack (top = 1-26, bottom = 27-52) was shown shuffled with one card
  // swapped in from the other half. `pos` is the intruder, `gone` the card of this half that left.
  | { t: 'half'; side: 'top' | 'bottom'; pos: number; gone: number };

export type Rng = () => number;

export function shuffle<T>(a: readonly T[], rng: Rng = Math.random): T[] {
  const r = [...a];
  for (let i = r.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [r[i], r[j]] = [r[j], r[i]];
  }
  return r;
}

const range = (n: number) => Array.from({ length: n }, (_, i) => i + 1);

export function acaanQuestion(rng: Rng = Math.random): Question {
  const pos = 1 + Math.floor(rng() * N);
  const n = 1 + Math.floor(rng() * N);
  return rng() < 0.7 ? { t: 'acaan', pos, n } : { t: 'acaann', pos, bottom: 1 + Math.floor(rng() * N) };
}

export type LessonKind = 'inorder' | 'p2c' | 'c2p' | 'mixed' | 'quads' | 'acaan' | 'swap' | 'neighbours';

export function buildQuestions(kind: LessonKind, rng: Rng = Math.random): Question[] {
  switch (kind) {
    case 'inorder': return range(N).map((pos) => ({ t: 'p2c', pos }));
    case 'p2c': return shuffle(range(N), rng).map((pos) => ({ t: 'p2c', pos }));
    case 'c2p': return shuffle(range(N), rng).map((pos) => ({ t: 'c2p', pos }));
    case 'mixed':
      return shuffle([...range(N).map((pos): Question => ({ t: 'p2c', pos })), ...range(N).map((pos): Question => ({ t: 'c2p', pos }))], rng);
    case 'neighbours':
      return shuffle(range(N), rng).slice(0, 12).map((pos): Question => ({ t: rng() < 0.5 ? 'next' : 'prev', pos }));
    case 'quads': return shuffle(RANKS, rng).slice(0, 5).map((rank) => ({ t: 'quad', rank }));
    case 'acaan': return Array.from({ length: 10 }, () => acaanQuestion(rng));
    case 'swap': {
      // 5 rounds; each swaps one card between the halves, then asks for the intruder in each half.
      const qs: Question[] = [];
      for (let r = 0; r < 5; r++) {
        const a = 1 + Math.floor(rng() * 26);
        const b = 27 + Math.floor(rng() * 26);
        qs.push({ t: 'half', side: 'top', pos: b, gone: a }, { t: 'half', side: 'bottom', pos: a, gone: b });
      }
      return qs;
    }
  }
}

/** The correct answer: a card string, a number, or (quad) the four positions. */
export function expected(q: Question): string | number | number[] {
  switch (q.t) {
    case 'p2c': return cardAt(q.pos);
    case 'c2p': return q.pos;
    case 'next': return cardAt(wrap(q.pos + 1));
    case 'prev': return cardAt(wrap(q.pos - 1));
    case 'quad': return positionsOfRank(q.rank);
    case 'acaan': return cardAt(acaanBottom(q.pos, q.n));
    case 'acaann': return acaanNumber(q.pos, q.bottom);
    case 'half': return cardAt(q.pos);
  }
}

/** The 26 positions shown for an odd-card-out question (shuffled): its half, minus `gone`, plus the intruder. */
export function halfContents(q: Extract<Question, { t: 'half' }>, rng: Rng = Math.random): number[] {
  const base = Array.from({ length: 26 }, (_, i) => i + 1 + (q.side === 'top' ? 0 : 26)).filter((p) => p !== q.gone);
  return shuffle([...base, q.pos], rng);
}
