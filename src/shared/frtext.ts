// Comparing a learner's typed French with the expected French.
// Strict about letters and accents (typing them is the practice); forgiving about case,
// spacing, apostrophe style, guillemets and trailing punctuation.

export function normFrench(s: string): string {
  return s
    .normalize('NFC')
    .replace(/[\u2019\u2018\u02bc`´]/g, "'")
    .replace(/[«»“”"]/g, ' ')
    .replace(/[\u00a0\u202f\u2009]/g, ' ')
    .replace(/\s+([?!:;,.])/g, '$1') // French spaces before punctuation
    .replace(/[.!?…\s]+$/u, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

export const sameFrench = (a: string, b: string) => normFrench(a) === normFrench(b);

const words = (s: string) => normFrench(s).split(/(?<=\S)\s+|(?=[,;:])|(?<=[,;:])/).filter(Boolean);

/** Which words of `target` the typed text got right (longest common subsequence), in target order. */
export function diffWords(typed: string, target: string): { w: string; ok: boolean }[] {
  const a = words(typed);
  const b = words(target);
  const dp = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  }
  const ok = new Array<boolean>(b.length).fill(false);
  for (let i = 0, j = 0; i < a.length && j < b.length; ) {
    if (a[i] === b[j]) (ok[j] = true), i++, j++;
    else if (dp[i + 1][j] >= dp[i][j + 1]) i++;
    else j++;
  }
  return b.map((w, k) => ({ w, ok: ok[k] }));
}
