import { describe, it, expect } from 'vitest';
import { isHallucination } from './hallucination.js';

describe('isHallucination', () => {
  it('drops the blocklist and empty text', () => {
    expect(isHallucination('')).toBe(true);
    expect(isHallucination('   ')).toBe(true);
    expect(isHallucination('.')).toBe(true);
    expect(isHallucination('...')).toBe(true);
    expect(isHallucination(',')).toBe(true);
    expect(isHallucination(' ! ? ')).toBe(true);
    expect(isHallucination('a.')).toBe(false);
    expect(isHallucination('thanks for watching')).toBe(true);
    expect(isHallucination('Thank you for watching!')).toBe(true);
    expect(isHallucination('Thank you for watching?')).toBe(true);
    expect(isHallucination('[blank_audio]')).toBe(true);
    expect(isHallucination('(music)')).toBe(true);
    expect(isHallucination('*music*')).toBe(true);
    expect(isHallucination('[silence]')).toBe(true);
    expect(isHallucination('like and subscribe')).toBe(true);
    expect(isHallucination('Copyright 2011 NET Foundation, all rights reserved.')).toBe(true);
    expect(isHallucination('copyright 2024 some org')).toBe(true);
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

  it('drops a short prompt-echo when duration is under 2s', () => {
    const prompt = 'Acme, Bristol, Tierwyn, Grok Build';
    expect(isHallucination('Bristol', 1.2, prompt)).toBe(true);
    expect(isHallucination('  BRISTOL  ', 0.4, prompt)).toBe(true);
  });

  it('keeps a prompt substring on longer audio and keeps text that is not in the prompt', () => {
    const prompt = 'Acme, Bristol, Tierwyn';
    expect(isHallucination('Bristol', 2.5, prompt)).toBe(false);
    expect(isHallucination('weather in London', 0.8, prompt)).toBe(false);
    expect(isHallucination('Bristol', 1.0)).toBe(false);
  });

  it('drops a prompt echo (or the prompt doubled / concatenated) on clips over 2s', () => {
    const prompt = 'Acme, Bristol, Tierwyn, Grok Build, index.ts | head -20';
    expect(isHallucination(prompt, 4, prompt)).toBe(true);
    expect(isHallucination(`${prompt}${prompt}`, 6, prompt)).toBe(true);
    expect(isHallucination('| head -20, index.ts | head -20, index.ts| head -20, index.ts', 5, prompt)).toBe(true);
    expect(isHallucination('Acme, Tierwyn, Bristol.', 3, prompt)).toBe(true);
  });

  it('keeps a real sentence that shares one vocab token', () => {
    const prompt = 'Acme, Bristol, Tierwyn, Grok Build';
    expect(isHallucination('ask Acme to run the tests', 3, prompt)).toBe(false);
    expect(isHallucination('what is Tierwyn doing right now', 4, prompt)).toBe(false);
    expect(isHallucination('Grok Build', 2.5, prompt)).toBe(false);
  });
});
