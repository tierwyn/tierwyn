import { describe, it, expect } from 'vitest';
import { createSentenceSplitter } from './voiceSentences.js';

function collect(chunks: string[], flush = true): string[] {
  const s = createSentenceSplitter();
  const out: string[] = [];
  for (const c of chunks) out.push(...s.push(c));
  if (flush) out.push(...s.flush());
  return out;
}

describe('createSentenceSplitter', () => {
  it('skips abbreviations and splits on a real sentence end', () => {
    expect(collect(['See e.g. the docs. Then go.']))
      .toEqual(['See e.g. the docs.', 'Then go.']);
    expect(collect(['Compare vs. rust. Mr. Smith and Dr. Jones agree.']))
      .toEqual(['Compare vs. rust.', 'Mr. Smith and Dr. Jones agree.']);
    expect(collect(['That is, i.e. a hint. Next.']))
      .toEqual(['That is, i.e. a hint.', 'Next.']);
  });

  it('skips single capital initials and decimals', () => {
    expect(collect(['Ask A. B. Smith to review. Done.']))
      .toEqual(['Ask A. B. Smith to review.', 'Done.']);
    expect(collect(['Wait 3.5 seconds. Then stop.']))
      .toEqual(['Wait 3.5 seconds.', 'Then stop.']);
  });

  it('merges fragments under 12 chars into the next sentence', () => {
    expect(collect(['Hi. How are you doing today?']))
      .toEqual(['Hi. How are you doing today?']);
    expect(collect(['OK.', ' I will send that along.']))
      .toEqual(['OK. I will send that along.']);
  });

  it('emits a held short fragment on flush', () => {
    expect(collect(['Stop.']))
      .toEqual(['Stop.']);
  });

  it('force-splits at 180 chars on the last comma, semicolon, or space', () => {
    const head = 'word '.repeat(30); // 150
    const rest = 'more words, then a long tail without a period that keeps going past the limit xx';
    const text = head + rest;
    expect(text.length).toBeGreaterThan(180);
    const out = collect([text]);
    expect(out.length).toBeGreaterThanOrEqual(1);
    expect(out[0]!.length).toBeLessThanOrEqual(180);
    expect(out.join(' ').replace(/\s+/g, ' ').trim()).toBe(text.replace(/\s+/g, ' ').trim());
  });

  it('first-chunk comma fast path once the clause is at least 40 chars', () => {
    const clause = 'The agent is still running your last request, so I will wait here.';
    expect(clause.indexOf(',')).toBeGreaterThanOrEqual(40);
    const s = createSentenceSplitter();
    const first = s.push(clause);
    expect(first[0]).toBe('The agent is still running your last request,');
    expect(s.flush()).toEqual(['so I will wait here.']);
  });

  it('does not fast-split a short comma clause', () => {
    expect(collect(['Alright, I will send that to the agent now.']))
      .toEqual(['Alright, I will send that to the agent now.']);
  });

  it('splits on newlines', () => {
    expect(collect(['This is the first line\nThis is the second line.']))
      .toEqual(['This is the first line', 'This is the second line.']);
  });

  it('flushes the remainder without a terminator', () => {
    expect(collect(['Hello there']))
      .toEqual(['Hello there']);
  });

  it('handles chunk boundaries mid-word and mid-sentence', () => {
    expect(collect(['Hel', 'lo there. Next sen', 'tence is here.']))
      .toEqual(['Hello there.', 'Next sentence is here.']);
  });

  it('waits for whitespace after a period across chunks', () => {
    const s = createSentenceSplitter();
    expect(s.push('Hello.')).toEqual([]);
    expect(s.push(' There we go.')).toEqual([]);
    expect(s.flush()).toEqual(['Hello. There we go.']);
  });

  it('treats unicode ellipsis as a terminator', () => {
    expect(collect(['Please hold on a moment… Then we continue.']))
      .toEqual(['Please hold on a moment…', 'Then we continue.']);
  });
});
