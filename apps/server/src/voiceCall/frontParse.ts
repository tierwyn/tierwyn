import { createSentenceSplitter } from '@tierwyn/shared';

export type FrontDecision = 'forward' | 'none' | 'wait' | 'ignore';

const TAG: Record<string, FrontDecision> = {
  F: 'forward',
  Q: 'forward',
  B: 'forward',
  N: 'none',
  W: 'wait',
  X: 'ignore',
};

/** `allowIgnore`: only spoken input can be noise; elsewhere a stray X is spoken as N. */
export function createFrontParser(opts: { allowIgnore?: boolean } = {}): {
  push(chunk: string): { decision?: FrontDecision; say: string[]; reading?: string; readOnly?: true; btw?: true };
  flush(): { decision: FrontDecision; say: string[]; text: string; reading?: string; readOnly?: true; btw?: true };
} {
  let head = '';
  let decided: FrontDecision | undefined;
  let readOnly = false;
  let btw = false;
  let body = '';
  let pendingSpeech = '';
  let reading: string | undefined;
  let readingConsumed = false;
  const splitter = createSentenceSplitter();

  /** F / Q / B / N / W / X, plus F: / F. / **F** / [F] / "F Okay". Not "For example", "Quick note", or "Before". */
  const TAG_LINE = /^\s*[*\[]*([FNWQBX])(?:[\]*.]*)?(?:\s*[:.\-–]\s*|\s+|$)(.*)$/i;
  const READING_LINE = /^\s*R:\s*(.*)$/;

  function parseTagLine(line: string): { tag?: FrontDecision; readOnly?: boolean; btw?: boolean; rest: string } {
    const m = line.match(TAG_LINE);
    if (!m) return { rest: line };
    const letter = m[1]!.toUpperCase();
    const tag = letter === 'X' && !opts.allowIgnore ? 'none' : TAG[letter];
    return { tag, readOnly: letter === 'Q', btw: letter === 'B', rest: (m[2] ?? '').trimStart() };
  }

  function takeTag(force: boolean): string {
    if (decided) return '';
    const nl = head.indexOf('\n');
    if (nl >= 0) {
      const line = head.slice(0, nl).trim();
      head = head.slice(nl + 1);
      const parsed = parseTagLine(line);
      decided = parsed.tag ?? 'none';
      readOnly = Boolean(parsed.tag && parsed.readOnly);
      btw = Boolean(parsed.tag && parsed.btw);
      return parsed.tag ? parsed.rest : line;
    }
    if (head.length >= 3 || force) {
      const raw = head;
      head = '';
      const parsed = parseTagLine(raw.trim());
      decided = parsed.tag ?? 'none';
      readOnly = Boolean(parsed.tag && parsed.readOnly);
      btw = Boolean(parsed.tag && parsed.btw);
      return parsed.tag ? parsed.rest : raw;
    }
    return '';
  }

  /** W and X never speak, whatever the model adds after the tag. */
  function silent(): boolean {
    return decided === 'wait' || decided === 'ignore';
  }

  function looksLikeReadingPrefix(s: string): boolean {
    return /^\s*$/.test(s) || /^\s*R(?::.*)?$/i.test(s);
  }

  /**
   * Process complete lines in `head` (and any trailing partial line when `force` is true).
   * For `forward`, holds `decision` + speech until an `R:` line is seen at ANY line position
   * or `flush()` is called. For `none`, strips stray `R:` lines without holding.
   */
  function consumeLines(force: boolean, tagRest: string): string {
    if (silent()) {
      readingConsumed = true;
      head = '';
      return '';
    }
    let speech = '';
    if (tagRest) {
      if (decided === 'forward' && !readingConsumed) {
        pendingSpeech += `${tagRest}\n`;
      } else {
        speech += tagRest;
      }
    }
    while (true) {
      const nl = head.indexOf('\n');
      if (nl < 0) break;
      const line = head.slice(0, nl);
      head = head.slice(nl + 1);
      const m = line.match(READING_LINE);
      if (m) {
        if (decided === 'forward' && !readingConsumed) {
          const value = (m[1] ?? '').trim();
          reading = value || undefined;
          readingConsumed = true;
          speech += pendingSpeech;
          pendingSpeech = '';
        }
        // Always suppress R: lines from spoken output and body text.
        continue;
      }
      if (decided === 'forward' && !readingConsumed) {
        pendingSpeech += `${line}\n`;
      } else {
        speech += `${line}\n`;
      }
    }
    if (force) {
      if (head) {
        const m = head.match(READING_LINE);
        if (m) {
          if (decided === 'forward' && !readingConsumed) {
            const value = (m[1] ?? '').trim();
            reading = value || undefined;
          }
        } else if (decided === 'forward' && !readingConsumed) {
          pendingSpeech += head;
        } else {
          speech += head;
        }
        head = '';
      }
      if (decided === 'forward' && !readingConsumed) {
        readingConsumed = true;
        speech += pendingSpeech;
        pendingSpeech = '';
      }
      readingConsumed = true;
    } else if (decided !== 'forward') {
      if (head && !looksLikeReadingPrefix(head)) {
        speech += head;
        head = '';
      }
      readingConsumed = true;
    }
    return speech;
  }

  function released(): boolean {
    return Boolean(decided) && (decided !== 'forward' || readingConsumed);
  }

  function pack(say: string[], decision?: FrontDecision): {
    decision?: FrontDecision;
    say: string[];
    reading?: string;
    readOnly?: true;
    btw?: true;
  } {
    return {
      ...(decision && released()
        ? {
          decision,
          ...(readOnly ? { readOnly: true as const } : {}),
          ...(btw ? { btw: true as const } : {}),
        }
        : {}),
      say,
      ...(reading ? { reading } : {}),
    };
  }

  return {
    push(chunk: string): { decision?: FrontDecision; say: string[]; reading?: string; readOnly?: true; btw?: true } {
      if (!chunk) return { say: [] };
      let speech = '';
      if (!decided) {
        head += chunk;
        const tagRest = takeTag(false);
        if (!decided) return { say: [] };
        if (silent()) {
          readingConsumed = true;
          return { decision: decided, say: [] };
        }
        speech = consumeLines(false, tagRest);
        if (!released()) return { say: [] };
      } else if (silent()) {
        return { decision: decided, say: [] };
      } else {
        head += chunk;
        speech = consumeLines(false, '');
        if (!released()) return { say: [] };
      }
      body += speech;
      return pack(splitter.push(speech), decided);
    },
    flush(): { decision: FrontDecision; say: string[]; text: string; reading?: string; readOnly?: true; btw?: true } {
      const tagRest = takeTag(true);
      const leftover = consumeLines(true, tagRest);
      if (leftover && !silent()) body += leftover;
      const say = silent() ? [] : [...splitter.push(leftover), ...splitter.flush()];
      return {
        decision: decided ?? 'none',
        say,
        text: body.trim(),
        ...(reading ? { reading } : {}),
        ...(readOnly ? { readOnly: true as const } : {}),
        ...(btw ? { btw: true as const } : {}),
      };
    },
  };
}
