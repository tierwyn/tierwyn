/** Spoken cancel of a not-yet-sent voice forward (F9). */

export function isScratchThat(text: string): boolean {
  const n = text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return n === 'scratch that' || n === 'cancel' || n === 'no wait' || n === 'stop that';
}
