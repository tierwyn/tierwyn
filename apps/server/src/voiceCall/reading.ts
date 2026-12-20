/**
 * Sanitise the optional F7 `R:` reading line before it is forwarded.
 */
const TAG_OR_CODE = /<[^>]*>/g;
const BACKTICKS = /`+/g;
const URL = /\bhttps?:\/\/\S+/gi;

export function sanitiseReading(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  let s = raw.replace(TAG_OR_CODE, ' ').replace(BACKTICKS, '').replace(URL, '');
  const nl = s.search(/[\r\n]/);
  if (nl >= 0) s = s.slice(0, nl);
  s = s.replace(/\s+/g, ' ').trim();
  if (!s) return undefined;
  if (s.length > 400) s = s.slice(0, 400).trimEnd();
  return s || undefined;
}

/** Short bare confirmations / pointers that need the voice's previous turn to make sense. */
const SHORT_REFERENTIAL = /^(?:yes|yeah|yep|yup|sure|ok|okay|please|go\s+ahead|ask(?:\s+it|\s+that)?|do\s+(?:it|that)|send\s+it|that\s+one|the\s+other\s+one|sounds\s+good)(?:[.,!?\s]+(?:please|ask|go\s+ahead|do\s+(?:it|that)|send\s+it|thanks|thank\s+you))*[.,!?]*$/i;

export function readingForDecision(opts: {
  raw: string | undefined;
  forward: boolean;
  heard: string;
  omit: boolean;
  lastVoiceSpoken?: string;
}): string | undefined {
  if (opts.omit || !opts.forward || !opts.heard.trim()) return undefined;
  const direct = sanitiseReading(opts.raw);
  if (direct) return direct;
  const words = opts.heard.trim().split(/\s+/);
  if (words.length <= 4 && SHORT_REFERENTIAL.test(opts.heard.trim())) {
    const prev = sanitiseReading(opts.lastVoiceSpoken);
    if (prev) return `In reply to voice assistant ("${prev}")`;
  }
  return undefined;
}
