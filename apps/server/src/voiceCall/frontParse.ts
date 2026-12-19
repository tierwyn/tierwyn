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

  function takeTag(force: boolean): string {
    if (decided) return '';
    const nl = head.indexOf('\n');
    if (nl >= 0) {
      const line = head.slice(0, nl).trim();
      head = head.slice(nl + 1);
      const tag = TAG[line];
      decided = tag ?? 'none';
      return tag ? '' : line;
    }
    if (head.length >= 3 || force) {
      const raw = head;
      head = '';
      const trimmed = raw.trim();
      const tag = TAG[trimmed];
      decided = tag ?? 'none';
      return tag ? '' : raw;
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
