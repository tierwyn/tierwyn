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
  if (opts.stats.low) return true;
  return isReferentialOnly(opts.heard, opts.reading);
}

export type ConfirmReply = 'yes' | 'no' | 'other';

const YES = new Set(['yes', 'yeah', 'yep', 'yea', 'send', 'go', 'correct', 'ok', 'okay']);
const NO = new Set(['no', 'nope', 'nah', 'cancel', 'scratch that', 'drop it']);

export function matchConfirmReply(text: string): ConfirmReply {
  const n = normaliseUtterance(text);
  if (!n) return 'other';
  if (YES.has(n) || YES.has(n.replace(/ please$/, ''))) return 'yes';
  if (NO.has(n) || NO.has(n.replace(/ please$/, ''))) return 'no';
  return 'other';
}

export function confirmPromptSay(heard: string, max = 200): string {
  const t = heard.trim().replace(/\s+/g, ' ');
  const clipped = t.length <= max ? t : `${t.slice(0, max - 1).trimEnd()}…`;
  return `I heard: ${clipped}. Send it?`;
}
