import { describe, it, expect } from 'vitest';
import { isTrailingHold } from './trailingHold.js';

describe('isTrailingHold', () => {
  it('holds on trailing conjunctions, fillers, and unfinished "I want to"', () => {
    expect(isTrailingHold('run the tests and')).toBe(true);
    expect(isTrailingHold('so')).toBe(true);
    expect(isTrailingHold('restart it,')).toBe(true);
    expect(isTrailingHold('um')).toBe(true);
    expect(isTrailingHold('I want you to')).toBe(true);
    expect(isTrailingHold('I want to')).toBe(true);
    expect(isTrailingHold('wait…')).toBe(true);
  });

  it('does not hold a finished sentence', () => {
    expect(isTrailingHold('run the tests please')).toBe(false);
    expect(isTrailingHold('and then restart it')).toBe(false);
    expect(isTrailingHold('')).toBe(false);
  });
});
