/** Whisper silence / outro hallucinations that must never reach the front model. */
const BLOCKLIST = new Set([
  'thanks for watching',
  'thanks for watching.',
  'thank you for watching',
  'thank you for watching.',
  '[blank_audio]',
  '(music)',
  '*music*',
  '[music]',
  '[silence]',
  '(silence)',
  'blank_audio',
]);

const SHORT_TOKENS = new Set(['you', 'bye', 'bye.', 'thanks', 'thank you', 'thank you.']);

export function isHallucination(text: string, durationSec?: number, prompt?: string): boolean {
  const trimmed = text.trim().toLowerCase().replace(/\s+/g, ' ');
  if (!trimmed) return true;
  if (BLOCKLIST.has(trimmed)) return true;
  if (
    durationSec != null
    && durationSec < 1.5
    && SHORT_TOKENS.has(trimmed)
  ) {
    return true;
  }
  if (prompt && durationSec != null && durationSec < 2) {
    const p = prompt.trim().toLowerCase().replace(/\s+/g, ' ');
    if (p.includes(trimmed)) return true;
  }
  return false;
}
