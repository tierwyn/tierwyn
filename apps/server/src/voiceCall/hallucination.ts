/** Whisper silence / outro hallucinations that must never reach the front model. */
const BLOCKLIST = new Set([
  'thank you.',
  'thank you',
  'thanks for watching',
  'thanks for watching.',
  'thank you for watching',
  'thank you for watching.',
  'you',
  'bye.',
  'bye',
  'thanks',
  '[blank_audio]',
  '(music)',
  '*music*',
  '[music]',
  '[silence]',
  '(silence)',
  'blank_audio',
]);

const SHORT_TOKENS = new Set(['you', 'bye', 'bye.', 'thanks', 'thank you', 'thank you.']);

export function isHallucination(text: string, durationSec?: number): boolean {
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
  return false;
}
