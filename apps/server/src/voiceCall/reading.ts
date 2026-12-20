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
  if (s.length > 200) s = s.slice(0, 200).trimEnd();
  return s || undefined;
}

export function readingForDecision(opts: {
  raw: string | undefined;
  forward: boolean;
  heard: string;
  omit: boolean;
}): string | undefined {
  if (opts.omit || !opts.forward || !opts.heard.trim()) return undefined;
  return sanitiseReading(opts.raw);
}
