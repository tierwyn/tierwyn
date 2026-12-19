import { createSentenceSplitter } from '@tierwyn/shared';

export type FrontDecision = 'forward' | 'none' | 'wait';

const TAG: Record<string, FrontDecision> = {
  F: 'forward',
  N: 'none',
  W: 'wait',
};

export function createFrontParser(): {
  push(chunk: string): { decision?: FrontDecision; say: string[] };
  flush(): { decision: FrontDecision; say: string[]; text: string };
} {
  let head = '';
  let decided: FrontDecision | undefined;
  let body = '';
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

  return {
    push(chunk: string): { decision?: FrontDecision; say: string[] } {
      if (!chunk) return { say: [] };
      let speech = '';
      if (!decided) {
        head += chunk;
        speech = takeTag(false);
        if (!decided) return { say: [] };
        speech += head;
        head = '';
        if (decided === 'wait') return { decision: decided, say: [] };
      } else if (decided === 'wait') {
        return { decision: decided, say: [] };
      } else {
        speech = chunk;
      }
      body += speech;
      return { decision: decided, say: splitter.push(speech) };
    },
    flush(): { decision: FrontDecision; say: string[]; text: string } {
      const leftover = takeTag(true);
      if (leftover && decided !== 'wait') body += leftover;
      const say = decided === 'wait' ? [] : [...splitter.push(leftover), ...splitter.flush()];
      return { decision: decided ?? 'none', say, text: body.trim() };
    },
  };
}
