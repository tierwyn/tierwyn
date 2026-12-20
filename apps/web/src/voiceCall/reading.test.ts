import { describe, it, expect } from 'vitest';
import { wrapForwardedText } from './reading.js';

describe('wrapForwardedText', () => {
  it('returns verbatim when there is no reading', () => {
    expect(wrapForwardedText('yes go ahead')).toBe('yes go ahead');
    expect(wrapForwardedText('yes go ahead', '  ')).toBe('yes go ahead');
  });

  it('puts verbatim first and labels the reading', () => {
    expect(wrapForwardedText('yes go ahead', 're-run the tests')).toBe(
      "yes go ahead\n\n(Voice assistant's reading, may be wrong; the operator's words above take precedence: re-run the tests)",
    );
  });
});
