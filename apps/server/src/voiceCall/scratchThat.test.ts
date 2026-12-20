import { describe, it, expect } from 'vitest';
import { isScratchThat } from './scratchThat.js';

describe('isScratchThat', () => {
  it('matches scratch that / cancel / no wait / stop that', () => {
    expect(isScratchThat('Scratch that!')).toBe(true);
    expect(isScratchThat('cancel')).toBe(true);
    expect(isScratchThat('no wait')).toBe(true);
    expect(isScratchThat('stop that')).toBe(true);
  });

  it('does not match a longer instruction', () => {
    expect(isScratchThat('cancel the deploy')).toBe(false);
    expect(isScratchThat('scratch that file')).toBe(false);
  });
});
