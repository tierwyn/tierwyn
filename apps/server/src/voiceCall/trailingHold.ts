/** Deterministic W when the transcript is clearly unfinished (F10). */
const TRAILING = /(\b(and|so|but|because|or|um|uh|like|then)|,|\.\.\.|…)\s*$/i;
const WANT_TO = /\bI want (you )?to\s*$/i;

export function isTrailingHold(text: string): boolean {
  const s = text.trimEnd();
  if (!s) return false;
  return TRAILING.test(s) || WANT_TO.test(s);
}
