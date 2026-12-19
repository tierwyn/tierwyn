import { describe, it, expect } from 'vitest';
import { isHallucination } from './hallucination.js';

describe('isHallucination', () => {
  it('drops the blocklist and empty text', () => {
    expect(isHallucination('')).toBe(true);
    expect(isHallucination('   ')).toBe(true);
    expect(isHallucination('thanks for watching')).toBe(true);
    expect(isHallucination('[blank_audio]')).toBe(true);
    expect(isHallucination('(music)')).toBe(true);
    expect(isHallucination('*music*')).toBe(true);
    expect(isHallucination('[silence]')).toBe(true);
  });

  it('drops a short blocklisted token from an utterance under 1.5s', () => {
    expect(isHallucination('thanks', 0.8)).toBe(true);
    expect(isHallucination('you', 1.2)).toBe(true);
  });

  it('keeps real one-word replies unless the clip is under 1.5s', () => {
    expect(isHallucination('thanks')).toBe(false);
    expect(isHallucination('bye')).toBe(false);
    expect(isHallucination('thank you')).toBe(false);
    expect(isHallucination('stop', 0.4)).toBe(false);
    expect(isHallucination('yes', 0.9)).toBe(false);
    expect(isHallucination('stop')).toBe(false);
    expect(isHallucination('run the tests please')).toBe(false);
  });
});
