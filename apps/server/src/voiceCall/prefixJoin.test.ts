import { describe, expect, it } from 'vitest';
import { joinHeldPrefix } from './prefixJoin.js';

describe('joinHeldPrefix', () => {
  it('puts a space between a held prefix and the next phrase', () => {
    expect(joinHeldPrefix('turn left and', 'go home')).toBe('turn left and go home');
  });

  it('does not double a space when the prefix already ends with whitespace', () => {
    expect(joinHeldPrefix('and then ', 'weather')).toBe('and then weather');
  });

  it('returns whichever side is present', () => {
    expect(joinHeldPrefix('', 'go home')).toBe('go home');
    expect(joinHeldPrefix('turn left and', '  ')).toBe('turn left and');
  });
});
