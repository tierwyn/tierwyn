import { describe, it, expect } from 'vitest';
import { createFrontParser } from './frontParse.js';

describe('createFrontParser', () => {
  it('parses F / N / W tags', () => {
    const f = createFrontParser();
    f.push('F\nOn it, sending that along now.\n');
    expect(f.flush()).toMatchObject({ decision: 'forward' });

    const n = createFrontParser();
    n.push('N\nThe agent is still running tests right now.\n');
    expect(n.flush()).toMatchObject({ decision: 'none' });

    const w = createFrontParser();
    w.push('W\n');
    expect(w.flush()).toMatchObject({ decision: 'wait', say: [], text: '' });
  });

  it('accepts a tag split across chunks', () => {
    const p = createFrontParser();
    expect(p.push('F').decision).toBeUndefined();
    const mid = p.push('\nThe agent is on it right now.');
    // Decision is held until an R: line or flush() so a late R: is not dropped.
    expect(mid.decision).toBeUndefined();
    const out = p.flush();
    expect(out.decision).toBe('forward');
    expect(out.text).toContain('The agent is on it right now');
  });

  it('treats a missing tag as N and keeps the buffered text as speech', () => {
    const p = createFrontParser();
    p.push('The agent finished the tests just now.');
    const out = p.flush();
    expect(out.decision).toBe('none');
    expect(out.text).toContain('The agent finished the tests just now');
  });

  it('X is silent for spoken input, even if the model explains itself', () => {
    const p = createFrontParser({ allowIgnore: true });
    expect(p.push('X\nPhantom phrase again, ignoring it.')).toEqual({ decision: 'ignore', say: [] });
    expect(p.flush()).toMatchObject({ decision: 'ignore', say: [], text: '' });
    const bare = createFrontParser({ allowIgnore: true });
    bare.push('X');
    expect(bare.flush()).toMatchObject({ decision: 'ignore', say: [] });
  });

  it('X on a report or greeting is spoken as N', () => {
    const p = createFrontParser();
    p.push('X\nThe tests passed.\n');
    expect(p.flush()).toMatchObject({ decision: 'none', text: 'The tests passed.' });
  });

  it('drops trailing junk after W', () => {
    const p = createFrontParser();
    const r = p.push('W\nplease keep listening to more');
    expect(r.decision).toBe('wait');
    expect(r.say).toEqual([]);
    expect(p.flush()).toMatchObject({ decision: 'wait', say: [], text: '' });
  });

  it('accepts F: / F Okay / **F** and does not speak the tag', () => {
    const colon = createFrontParser();
    colon.push('F: On it, sending that along now.\n');
    const a = colon.flush();
    expect(a.decision).toBe('forward');
    expect(a.text).toMatch(/^On it/);
    expect(a.text).not.toMatch(/^F/);

    const okay = createFrontParser();
    okay.push('F Okay, sending it.\n');
    const b = okay.flush();
    expect(b.decision).toBe('forward');
    expect(b.text).toMatch(/^Okay/);
    expect(b.text).not.toMatch(/^F\b/);

    const wrapped = createFrontParser();
    wrapped.push('**F**\nOn it, sending that along now.\n');
    expect(wrapped.flush().decision).toBe('forward');
  });

  it('does not treat For example as a tag', () => {
    const p = createFrontParser();
    p.push('For example the agent is still running tests right now.');
    const out = p.flush();
    expect(out.decision).toBe('none');
    expect(out.text).toContain('For example');
  });

  it('extracts an R: line after F and does not speak it', () => {
    const p = createFrontParser();
    const r = p.push('F\nR: re-run the tests\nOn it.\n');
    expect(r.decision).toBe('forward');
    expect(r.reading).toBe('re-run the tests');
    const out = p.flush();
    expect(out.reading).toBe('re-run the tests');
    expect(out.text).toMatch(/On it/);
    expect(out.text).not.toMatch(/re-run/);
    expect(out.say.join(' ')).not.toMatch(/re-run/);
  });

  it('does not speak an R: line on N', () => {
    const p = createFrontParser();
    p.push('N\nR: should not forward\nThe agent is still running.\n');
    const out = p.flush();
    expect(out.decision).toBe('none');
    expect(out.reading).toBeUndefined();
    expect(out.text).toContain('The agent is still running');
    expect(out.text).not.toContain('should not forward');
  });

  it('extracts an R: line even after an acknowledgment line and does not speak it', () => {
    const p = createFrontParser();
    const mid = p.push('F\nSending that over.\nR: Investigate why the first message comes out lower tone.\n');
    const out = p.flush();
    expect(mid.decision).toBe('forward');
    expect(mid.reading).toBe('Investigate why the first message comes out lower tone.');
    expect([...mid.say, ...out.say].join(' ')).not.toContain('R:');
    expect([...mid.say, ...out.say].join(' ')).not.toContain('lower tone');
    expect(out.text).toBe('Sending that over.');
    expect(out.reading).toBe('Investigate why the first message comes out lower tone.');
  });

  it('extracts a late R: line when streamed in small chunks', () => {
    const p = createFrontParser();
    const input = 'F\nOn it.\nR: Check the prod logs for the restart.\n';
    const said: string[] = [];
    let decision: string | undefined;
    let reading: string | undefined;
    for (let i = 0; i < input.length; i += 3) {
      const r = p.push(input.slice(i, i + 3));
      if (r.decision) decision = r.decision;
      if (r.reading) reading = r.reading;
      said.push(...r.say);
    }
    const out = p.flush();
    said.push(...out.say);
    expect(decision ?? out.decision).toBe('forward');
    expect(reading ?? out.reading).toBe('Check the prod logs for the restart.');
    expect(said.join(' ')).not.toContain('R:');
    expect(said.join(' ')).not.toContain('prod logs');
    expect(out.text).toBe('On it.');
  });

  it('empty reply is N with no speech', () => {
    const p = createFrontParser();
    expect(p.flush()).toEqual({ decision: 'none', say: [], text: '', untagged: true });
  });

  it('parses Q as a read-only forward', () => {
    const p = createFrontParser();
    p.push('Q\nChecking with the agent.\n');
    expect(p.flush()).toMatchObject({ decision: 'forward', readOnly: true, text: 'Checking with the agent.' });
  });

  it('Q holds for an R: line like F', () => {
    const p = createFrontParser();
    const r = p.push('Q\nR: which branch is checked out\nChecking.\n');
    expect(r).toMatchObject({ decision: 'forward', readOnly: true, reading: 'which branch is checked out' });
  });

  it('F is not read-only and "Quick note" is not a tag', () => {
    const f = createFrontParser();
    f.push('F\nOn it.\n');
    expect(f.flush().readOnly).toBeUndefined();
    const q = createFrontParser();
    q.push('Quick note, the agent is idle.');
    expect(q.flush()).toMatchObject({ decision: 'none' });
  });

  it('parses B as a btw decision', () => {
    const p = createFrontParser();
    p.push('B\nLet me check.\n');
    const out = p.flush();
    expect(out).toMatchObject({ decision: 'forward', btw: true, text: 'Let me check.' });
    expect(out.readOnly).toBeUndefined();
  });

  it('"Before" is not a tag', () => {
    const p = createFrontParser();
    p.push('Before we continue, the agent is idle.');
    const out = p.flush();
    expect(out).toMatchObject({ decision: 'none', untagged: true });
    expect(out.btw).toBeUndefined();
  });

  it('ignores leading blank lines before a tag and still reads R:', () => {
    const p = createFrontParser({ requireTag: true });
    p.push('\n\nF\nR: check the build\nOn it.\n');
    const out = p.flush();
    expect(out).toMatchObject({ decision: 'forward', reading: 'check the build', text: 'On it.' });
    expect(out.untagged).toBeUndefined();
  });

  it('requireTag holds untagged chunks silently and flags untagged on flush', () => {
    const p = createFrontParser({ requireTag: true });
    expect(p.push('Let')).toEqual({ say: [] });
    expect(p.push(' me')).toEqual({ say: [] });
    expect(p.push(' check.')).toEqual({ say: [] });
    expect(p.flush()).toEqual({ decision: 'none', say: [], text: 'Let me check.', untagged: true });
  });

  it('requireTag speaks nothing on a misplaced late tag', () => {
    const p = createFrontParser({ requireTag: true });
    const mid = p.push('Sending it now.\n\nF: x\nR: y\n');
    expect(mid).toEqual({ say: [] });
    const out = p.flush();
    expect(out.decision).toBe('none');
    expect(out.untagged).toBe(true);
    expect(out.say).toEqual([]);
  });

  it('requireTag still streams a tagged N before flush', () => {
    const p = createFrontParser({ requireTag: true });
    const mid = p.push('N\nThe tests passed. Still going');
    expect(mid.decision).toBe('none');
    expect(mid.say).toEqual(['The tests passed.']);
    const out = p.flush();
    expect(out.untagged).toBeUndefined();
  });
});
