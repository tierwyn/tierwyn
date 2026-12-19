/**
 * Streaming sentence splitter for voice-call TTS.
 *
 * Split after `.` `!` `?` `…` followed by whitespace, and after `\n`.
 * Skip abbreviations (e.g., i.e., vs., Mr., Dr., single capital initials)
 * and decimals (3.5). Merge fragments under 12 chars into the next sentence.
 * Force a split at 180 chars on the last `,`/`;`/space. The first emitted
 * chunk may break at a `,` once it is ≥ 40 chars.
 */

const ABBREVS = ['e.g.', 'i.e.', 'vs.', 'mr.', 'dr.'];
const MIN_MERGE = 12;
const FIRST_COMMA = 40;
const FORCE_AT = 180;

export function createSentenceSplitter(): {
  push(chunk: string): string[];
  flush(): string[];
} {
  let buf = '';
  let firstEmitted = false;
  let held = '';

  function emit(sentence: string, out: string[]): void {
    const trimmed = sentence.replace(/\s+/g, ' ').trim();
    if (!trimmed) return;
    if (held) {
      out.push(`${held} ${trimmed}`);
      held = '';
      firstEmitted = true;
      return;
    }
    if (trimmed.length < MIN_MERGE) {
      held = trimmed;
      return;
    }
    firstEmitted = true;
    out.push(trimmed);
  }

  function extract(force: boolean): string[] {
    const out: string[] = [];
    while (buf.length) {
      const end = findSplit(buf, !firstEmitted && !held, force);
      if (end === null) break;
      const piece = buf.slice(0, end);
      buf = buf.slice(end);
      emit(piece, out);
    }
    if (force && buf.trim()) {
      emit(buf, out);
      buf = '';
    }
    if (force && held) {
      out.push(held);
      held = '';
    }
    return out;
  }

  return {
    push(chunk: string): string[] {
      if (!chunk) return [];
      buf += chunk;
      return extract(false);
    },
    flush(): string[] {
      return extract(true);
    },
  };
}

function findSplit(buf: string, first: boolean, force: boolean): number | null {
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === '\n') return i + 1;

    const ellipsis = buf[i] === '…' ? 1 : buf.startsWith('...', i) ? 3 : 0;
    if (ellipsis) {
      const after = i + ellipsis;
      if (after < buf.length && isWs(buf[after])) return skipWs(buf, after);
      if (force && after === buf.length) return after;
      continue;
    }

    const ch = buf[i];
    if (ch === '.' || ch === '!' || ch === '?') {
      if (ch === '.' && skipPeriod(buf, i)) continue;
      const after = i + 1;
      if (after < buf.length && isWs(buf[after])) return skipWs(buf, after);
      if (force && after === buf.length) return after;
    }
  }

  if (first) {
    const comma = firstCommaAt(buf);
    if (comma !== null) return comma + 1;
  }

  if (buf.length >= FORCE_AT) {
    const cut = lastBreak(buf, FORCE_AT);
    return cut ?? FORCE_AT;
  }

  return force ? buf.length : null;
}

function skipPeriod(buf: string, i: number): boolean {
  if (i > 0 && i + 1 < buf.length && isDigit(buf[i - 1]) && isDigit(buf[i + 1])) return true;
  const before = buf.slice(0, i + 1).toLowerCase();
  for (const a of ABBREVS) {
    if (before.endsWith(a)) return true;
  }
  if (i >= 1 && isUpper(buf[i - 1]) && (i === 1 || !isLetter(buf[i - 2]!))) return true;
  return false;
}

function firstCommaAt(buf: string): number | null {
  for (let i = FIRST_COMMA; i < buf.length && i < FORCE_AT; i++) {
    if (buf[i] === ',') return i;
  }
  return null;
}

function lastBreak(buf: string, cap: number): number | null {
  const slice = buf.slice(0, cap);
  for (let i = slice.length - 1; i >= 0; i--) {
    const c = slice[i];
    if (c === ',' || c === ';' || c === ' ') return i + 1;
  }
  return null;
}

function skipWs(buf: string, i: number): number {
  while (i < buf.length && isWs(buf[i]!)) i++;
  return i;
}

function isWs(c: string): boolean {
  return c === ' ' || c === '\t' || c === '\n' || c === '\r';
}
function isDigit(c: string): boolean {
  return c >= '0' && c <= '9';
}
function isUpper(c: string): boolean {
  return c >= 'A' && c <= 'Z';
}
function isLetter(c: string): boolean {
  return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z');
}
