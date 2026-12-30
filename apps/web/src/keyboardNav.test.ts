import { describe, it, expect } from 'vitest';
import { stepIndex } from './keyboardNav.js';

describe('keyboardNav stepIndex', () => {
  it('steps forward and backward with wrap-around', () => {
    expect(stepIndex(0, 4, 1)).toBe(1);
    expect(stepIndex(3, 4, 1)).toBe(0);
    expect(stepIndex(0, 4, -1)).toBe(3);
    expect(stepIndex(2, 4, -1)).toBe(1);
  });

  it('handles empty list and unindexed current', () => {
    expect(stepIndex(0, 0, 1)).toBe(-1);
    expect(stepIndex(-1, 3, 1)).toBe(0);
    expect(stepIndex(-1, 3, -1)).toBe(2);
  });
});
