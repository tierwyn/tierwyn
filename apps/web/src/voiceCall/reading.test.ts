import { describe, it, expect } from 'vitest';
import { wrapForwardedText } from './reading.js';

describe('wrapForwardedText', () => {
  it('returns verbatim when there is no reading', () => {
    expect(wrapForwardedText('yes go ahead')).toBe('yes go ahead');
    expect(wrapForwardedText('yes go ahead', '  ')).toBe('yes go ahead');
  });

  it('puts verbatim first and labels the reading for normal utterances', () => {
    expect(wrapForwardedText('check the logs for the error', 're-run the tests')).toBe(
      "check the logs for the error\n\n(Voice assistant's reading, may be wrong; the operator's words above take precedence: re-run the tests)",
    );
  });

  it('promotes the reading when the operator gives a bare voice reply', () => {
    expect(wrapForwardedText('Yes, please.', 'Tell me whether the deploy succeeded.')).toBe(
      'Tell me whether the deploy succeeded.\n\n(Operator replied "Yes, please." to the voice assistant.)',
    );
  });
});
