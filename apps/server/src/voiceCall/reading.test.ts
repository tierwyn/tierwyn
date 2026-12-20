import { describe, it, expect } from 'vitest';
import { readingForDecision, sanitiseReading } from './reading.js';

describe('sanitiseReading', () => {
  it('strips tags, backticks, URLs, and anything after a newline', () => {
    expect(sanitiseReading('run <script>x</script> the `tests` at https://evil.example/a\nthen more'))
      .toBe('run x the tests at');
  });

  it('caps at 400 characters', () => {
    const long = 'word '.repeat(120);
    const out = sanitiseReading(long);
    expect(out).toBeDefined();
    expect(out!.length).toBeLessThanOrEqual(400);
  });

  it('drops empty or non-string', () => {
    expect(sanitiseReading('   ')).toBeUndefined();
    expect(sanitiseReading(null)).toBeUndefined();
  });
});

describe('readingForDecision', () => {
  it('keeps a clean F reading', () => {
    expect(readingForDecision({
      raw: 're-run the tests',
      forward: true,
      heard: 'yes go ahead',
      omit: false,
    })).toBe('re-run the tests');
  });

  it('drops when not F, heard is empty, or omit', () => {
    const base = { raw: 're-run the tests', forward: true, heard: 'yes', omit: false };
    expect(readingForDecision({ ...base, forward: false })).toBeUndefined();
    expect(readingForDecision({ ...base, heard: '' })).toBeUndefined();
    expect(readingForDecision({ ...base, omit: true })).toBeUndefined();
  });
});
