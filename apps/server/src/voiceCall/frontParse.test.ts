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
    expect(mid.decision).toBe('forward');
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

  it('empty reply is N with no speech', () => {
    const p = createFrontParser();
    expect(p.flush()).toEqual({ decision: 'none', say: [], text: '' });
  });
});
