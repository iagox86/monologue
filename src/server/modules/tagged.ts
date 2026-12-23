/** Tagged lines (`@tag text`) instead of JSON: quotes in dialogue break JSON. First occurrence of a tag wins. */
export function parseTagged(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^[-*\s]*@(\w+)\s*(.*)$/);
    if (m && !out.has(m[1].toLowerCase())) out.set(m[1].toLowerCase(), m[2].trim());
  }
  return out;
}

/** Models like to add markdown; the app shows plain text. */
export const plain = (s: string | undefined) => (s ?? '').replace(/\*{1,2}([^*]+)\*{1,2}/g, '$1').replace(/`/g, '').trim();
