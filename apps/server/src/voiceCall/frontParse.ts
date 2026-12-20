import { createSentenceSplitter } from '@tierwyn/shared';

export type FrontDecision = 'forward' | 'none' | 'wait';

const TAG: Record<string, FrontDecision> = {
  F: 'forward',
  N: 'none',
  W: 'wait',
};

export function createFrontParser(): {
  push(chunk: string): { decision?: FrontDecision; say: string[]; reading?: string };
  flush(): { decision: FrontDecision; say: string[]; text: string; reading?: string };
} {
  let head = '';
  let decided: FrontDecision | undefined;
  let body = '';
  let reading: string | undefined;
  let readingConsumed = false;
  const splitter = createSentenceSplitter();

  /** F / N / W, plus F: / F. / **F** / [F] / "F Okay". Not "For example". */
  const TAG_LINE = /^\s*[*\[]*([FNW])(?:[\]*.]*)?(?:\s*[:.\-–]\s*|\s+|$)(.*)$/i;

  function parseTagLine(line: string): { tag?: FrontDecision; rest: string } {
    const m = line.match(TAG_LINE);
    if (!m) return { rest: line };
    const tag = TAG[m[1]!.toUpperCase()];
    return { tag, rest: (m[2] ?? '').trimStart() };
  }

  function takeTag(force: boolean): string {
    if (decided) return '';
    const nl = head.indexOf('\n');
    if (nl >= 0) {
      const line = head.slice(0, nl).trim();
      head = head.slice(nl + 1);
      const parsed = parseTagLine(line);
      decided = parsed.tag ?? 'none';
      return parsed.tag ? parsed.rest : line;
    }
    if (head.length >= 3 || force) {
      const raw = head;
      head = '';
      const parsed = parseTagLine(raw.trim());
      decided = parsed.tag ?? 'none';
      return parsed.tag ? parsed.rest : raw;
    }
    return '';
  }

  function looksLikeReadingPrefix(s: string): boolean {
    return /^\s*$/.test(s) || /^\s*R(?::.*)?$/i.test(s);
  }

  /** Consume an `R:` first body line. Returns remaining speech from `head`. */
  function takeReading(force: boolean, tagRest: string): string {
    if (readingConsumed) {
      const speech = head;
      head = '';
      return speech;
    }
    if (decided === 'wait') {
      readingConsumed = true;
      head = '';
      return '';
    }
    const nl = head.indexOf('\n');
    if (nl < 0 && !force) {
      if (head === '' && tagRest) {
        readingConsumed = true;
        return '';
      }
      if (looksLikeReadingPrefix(head)) return '';
      readingConsumed = true;
      const speech = head;
      head = '';
      return speech;
    }
    const line = nl >= 0 ? head.slice(0, nl) : head;
    const m = line.match(/^\s*R:\s*(.*)$/);
    if (m) {
      if (decided === 'forward') {
        const value = (m[1] ?? '').trim();
        reading = value || undefined;
      }
      head = nl >= 0 ? head.slice(nl + 1) : '';
    }
    readingConsumed = true;
    const speech = head;
    head = '';
    return speech;
  }

  function released(): boolean {
    return Boolean(decided) && (decided !== 'forward' || readingConsumed);
  }

  function pack(say: string[], decision?: FrontDecision): {
    decision?: FrontDecision;
    say: string[];
    reading?: string;
  } {
    return {
      ...(decision && released() ? { decision } : {}),
      say,
      ...(reading ? { reading } : {}),
    };
  }

  return {
    push(chunk: string): { decision?: FrontDecision; say: string[]; reading?: string } {
      if (!chunk) return { say: [] };
      let speech = '';
      if (!decided) {
        head += chunk;
        speech = takeTag(false);
        if (!decided) return { say: [] };
        if (decided === 'wait') {
          readingConsumed = true;
          return { decision: decided, say: [] };
        }
        speech += takeReading(false, speech);
        if (!released()) return { say: [] };
      } else if (decided === 'wait') {
        return { decision: decided, say: [] };
      } else if (!readingConsumed) {
        head += chunk;
        speech = takeReading(false, '');
        if (!released()) return { say: [] };
      } else {
        speech = chunk;
      }
      body += speech;
      return pack(splitter.push(speech), decided);
    },
    flush(): { decision: FrontDecision; say: string[]; text: string; reading?: string } {
      const leftoverTag = takeTag(true);
      const leftover = leftoverTag + takeReading(true, leftoverTag);
      if (leftover && decided !== 'wait') body += leftover;
      const say = decided === 'wait' ? [] : [...splitter.push(leftover), ...splitter.flush()];
      return {
        decision: decided ?? 'none',
        say,
        text: body.trim(),
        ...(reading ? { reading } : {}),
      };
    },
  };
}
