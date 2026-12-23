/** Whisper token confidence + confirm-reply matching for voice-call F8. */

import type { WhisperToken } from '../adapters/whisper.js';
export type { WhisperToken };

const STOPWORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'but', 'to', 'of', 'in', 'on', 'for', 'is', 'are',
  'was', 'were', 'be', 'been', 'am', 'do', 'did', 'does', 'not', 'no', 'so', 'if',
  'at', 'as', 'by', 'from', 'with', 'this', 'that', 'these', 'those', 'i', 'you',
  'we', 'they', 'he', 'she', 'it', 'me', 'my', 'your', 'our', 'us',
]);

const REFERENTIAL = new Set([
  'yes',
  'yeah',
  'yep',
  'yea',
  'go ahead',
  'yes go ahead',
  'do that',
  'that one',
  'the other one',
]);

export function lettersOf(text: string): string {
  return text.replace(/[^\p{L}]/gu, '');
}

export function isWordLikeToken(text: string): boolean {
  const letters = lettersOf(text);
  if (letters.length < 3) return false;
  return !STOPWORDS.has(letters.toLowerCase());
}

export interface ConfidenceStats {
  minP?: number;
  meanP?: number;
  lowTokens: string[];
  low: boolean;
}

export function confidenceFromTokens(tokens: WhisperToken[]): ConfidenceStats {
  if (tokens.length === 0) return { lowTokens: [], low: false };
  let minP = Infinity;
  let sum = 0;
  const lowTokens: string[] = [];
  for (const tok of tokens) {
    minP = Math.min(minP, tok.p);
    sum += tok.p;
    if (isWordLikeToken(tok.text) && tok.p < 0.3) {
      lowTokens.push(tok.text.trim());
    }
  }
  const meanP = sum / tokens.length;
  const low = lowTokens.length > 0 || meanP < 0.55;
  return {
    minP: Number.isFinite(minP) ? minP : undefined,
    meanP,
    lowTokens,
    low,
  };
}

export function normaliseUtterance(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function wordCount(text: string): number {
  const n = normaliseUtterance(text);
  if (!n) return 0;
  return n.split(' ').length;
}

export function isReferentialOnly(text: string, reading?: string): boolean {
  if (reading && reading.trim()) return false;
  if (wordCount(text) > 5) return false;
  return REFERENTIAL.has(normaliseUtterance(text));
}

export function shouldConfirm(opts: {
  enabled: boolean;
  heard: string;
  reading?: string;
  stats: ConfidenceStats;
}): boolean {
  if (!opts.enabled) return false;
  if (!opts.heard.trim()) return false;
  if (opts.stats.low) {
    const words = wordCount(opts.heard);
    if (words < LONG_UTTERANCE_WORDS) return true;
    // ponytail: long utterances confirm only when badly unsure; one weak word or a
    // mean just under 0.55 is normal for a correctly heard sentence.
    const { meanP, lowTokens } = opts.stats;
    if ((meanP !== undefined && meanP < BAD_MEAN_P) || lowTokens.length / words > BAD_LOW_SHARE) return true;
  }
  return isReferentialOnly(opts.heard, opts.reading);
}

const LONG_UTTERANCE_WORDS = 8;
const BAD_MEAN_P = 0.4;
const BAD_LOW_SHARE = 0.25;

export type ConfirmReply = 'yes' | 'no' | 'other';

const YES = new Set(['yes', 'yeah', 'yep', 'yea', 'yup', 'sure', 'right', 'send', 'go', 'correct', 'ok', 'okay']);
/** Words that may pad a yes ("yes, you can send it", "go ahead please") without adding a new instruction. */
const YES_PADDING = new Set(['ahead', 'it', 'you', 'can', 'please', 'just', 'do', 'that', 'send', 'now', 'this', 'for', 'me', 'should']);
const NO = new Set(['no', 'nope', 'nah', 'cancel', 'scratch that', 'drop it']);

export function matchConfirmReply(text: string): ConfirmReply {
  const n = normaliseUtterance(text);
  if (!n) return 'other';
  // The mic picking up the end of our own "Should I send this for you?" is not a yes.
  if (n.endsWith('for you')) return 'other';
  const words = n.split(' ');
  // Every word is a yes-word or padding, and at least one is a yes-word: "yes run the tests" stays other.
  if (words.length <= 8 && words.some((w) => YES.has(w)) && words.every((w) => YES.has(w) || YES_PADDING.has(w))) {
    return 'yes';
  }
  if (NO.has(n) || NO.has(n.replace(/ please$/, ''))) return 'no';
  return 'other';
}

export function confirmPromptSay(heard: string, max = 200, target?: string): string {
  const t = heard.trim().replace(/\s+/g, ' ');
  const clipped = t.length <= max ? t : `${t.slice(0, max - 1).trimEnd()}…`;
  return target
    ? `I heard: ${clipped}. Should I send this to ${target} for you?`
    : `I heard: ${clipped}. Should I send this for you?`;
}

export function guardPromptSay(target: string): string {
  return `Should I send that to ${target} for you?`;
}
