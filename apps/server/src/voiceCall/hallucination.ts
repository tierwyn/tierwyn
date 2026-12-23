/** Whisper silence / outro hallucinations that must never reach the front model. */
const BLOCKLIST = new Set([
  'thanks for watching',
  'thanks for watching.',
  'thank you for watching',
  'thank you for watching.',
  'thank you for watching!',
  // Copyright boilerplate Whisper invents on silence/music
  'copyright',
  'all rights reserved',
  'subtitles by',
  'subtitles by the amara.org community',
  'transcript by',
  'like and subscribe',
  'please subscribe',
  'don\'t forget to subscribe',
  // Common Whisper silence outro hallucinations
  '[blank_audio]',
  '(music)',
  '*music*',
  '[music]',
  '[silence]',
  '(silence)',
  'blank_audio',
]);

const SHORT_TOKENS = new Set(['you', 'bye', 'bye.', 'thanks', 'thank you', 'thank you.']);

/** Whitespace-only or punctuation-only (no alphanumeric) — not speech. */
export function isBlankTranscript(text: string): boolean {
  return !/[A-Za-z0-9]/.test(text);
}

const words = (s: string): string[] =>
  (s.toLowerCase().match(/[a-z0-9][a-z0-9._-]*/g) ?? []).map((w) => w.replace(/[._-]+$/, ''));

/**
 * Whisper echoes its initial prompt on quiet / unclear audio, at any clip length.
 * Echo = 3+ words, every one of them a prompt word. Real speech almost always
 * carries a word outside the vocabulary prompt.
 * ponytail: word-set heuristic; an all-vocab 3-word reply ("Acme Tierwyn Bristol") is dropped.
 */
function isPromptEcho(text: string, prompt: string): boolean {
  const heard = words(text);
  if (heard.length < 3) return false;
  const vocab = new Set(words(prompt));
  // A doubled echo glues the seam ("…20" + "Acme…" → "20acme"), so accept one split.
  const inVocab = (w: string) =>
    vocab.has(w) || [...w].some((_, i) => i > 0 && vocab.has(w.slice(0, i)) && vocab.has(w.slice(i)));
  return heard.every(inVocab);
}

export function isHallucination(text: string, durationSec?: number, prompt?: string): boolean {
  const trimmed = text.trim().toLowerCase().replace(/\s+/g, ' ');
  if (!trimmed || isBlankTranscript(trimmed)) return true;
  // Strip trailing punctuation before blocklist lookup so "Thank you for watching!" matches.
  const normalised = trimmed.replace(/[!?.]+$/, '').trimEnd();
  if (BLOCKLIST.has(trimmed) || BLOCKLIST.has(normalised)) return true;
  // Copyright lines vary ("Copyright 2011 NET Foundation…") — catch by prefix pattern.
  if (/^copyright\s+\d{4}/.test(trimmed)) return true;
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
  if (prompt && isPromptEcho(trimmed, prompt)) return true;
  return false;
}
