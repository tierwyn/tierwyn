import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import {
  PTT_MIN_MS,
  PTT_PRE_ROLL_MS,
  beginPtt,
  endPtt,
  isActivateTarget,
  isSilentClip,
  isTypingTarget,
  normaliseInputMode,
  spaceStartsPtt,
  toggleInputMode,
} from './pushToTalk.js';

describe('normaliseInputMode', () => {
  it('defaults to auto and accepts push', () => {
    expect(normaliseInputMode(undefined)).toBe('auto');
    expect(normaliseInputMode('auto')).toBe('auto');
    expect(normaliseInputMode('push')).toBe('push');
    expect(normaliseInputMode('hold')).toBe('auto');
  });
});

describe('toggleInputMode', () => {
  it('flips auto ↔ push', () => {
    expect(toggleInputMode('auto')).toBe('push');
    expect(toggleInputMode('push')).toBe('auto');
  });
});

describe('isTypingTarget / isActivateTarget', () => {
  it('treats form fields and contenteditable as typing', () => {
    expect(isTypingTarget({ tagName: 'INPUT' })).toBe(true);
    expect(isTypingTarget({ tagName: 'textarea' })).toBe(true);
    expect(isTypingTarget({ tagName: 'SELECT' })).toBe(true);
    expect(isTypingTarget({ tagName: 'DIV', isContentEditable: true })).toBe(true);
    expect(isTypingTarget({ tagName: 'DIV', role: 'textbox' })).toBe(true);
    expect(isTypingTarget({ tagName: 'DIV' })).toBe(false);
    expect(isTypingTarget(null)).toBe(false);
  });

  it('treats buttons and links as activate targets', () => {
    expect(isActivateTarget({ tagName: 'BUTTON' })).toBe(true);
    expect(isActivateTarget({ tagName: 'A' })).toBe(true);
    expect(isActivateTarget({ tagName: 'DIV', role: 'switch' })).toBe(true);
    expect(isActivateTarget({ tagName: 'SPAN' })).toBe(false);
  });
});

describe('spaceStartsPtt', () => {
  it('starts on Space when not typing, repeating, or activating a control', () => {
    expect(spaceStartsPtt({ key: ' ', typing: false })).toBe(true);
    expect(spaceStartsPtt({ key: 'Spacebar', typing: false })).toBe(true);
    expect(spaceStartsPtt({ key: ' ', typing: true })).toBe(false);
    expect(spaceStartsPtt({ key: ' ', typing: false, repeat: true })).toBe(false);
    expect(spaceStartsPtt({ key: ' ', typing: false, activate: true })).toBe(false);
    expect(spaceStartsPtt({ key: 'a', typing: false })).toBe(false);
  });
});

describe('beginPtt / endPtt', () => {
  it('startT is press minus pre-roll', () => {
    const hold = beginPtt(5000);
    expect(hold).toEqual({ pressT: 5000 });
    expect(endPtt(hold, 5400)).toEqual({
      startT: 5000 - PTT_PRE_ROLL_MS,
      endT: 5400,
    });
  });

  it('returns null when the hold is too short or missing', () => {
    expect(endPtt(null, 1000)).toBeNull();
    expect(endPtt(beginPtt(1000), 1050)).toBeNull();
    expect(endPtt(beginPtt(1000), 1000)).toBeNull();
    expect(endPtt(beginPtt(1000), 900)).toBeNull();
    expect(beginPtt(Number.NaN)).toBeNull();
  });

  it('drops an accidental tap: 140 ms holds no speech and Whisper invents words for it', () => {
    expect(endPtt({ pressT: 1000 }, 1140)).toBeNull();
    expect(endPtt({ pressT: 1000 }, 1300)).not.toBeNull();
  });

  it('the talk button opts out of touch panning, which would cancel the hold', () => {
    const css = readFileSync(new URL('../styles/index.css', import.meta.url), 'utf8');
    const rule = css.match(/\.voice-call-chip\.is-ptt \{[^}]*\}/)?.[0] ?? '';
    expect(rule).toContain('touch-action: none');
  });

  it('accepts a hold of at least minMs', () => {
    expect(endPtt(beginPtt(0), PTT_MIN_MS)).toEqual({ startT: -PTT_PRE_ROLL_MS, endT: PTT_MIN_MS });
    expect(endPtt(beginPtt(0), PTT_MIN_MS - 1)).toBeNull();
  });

  it('spots a hold with nothing audible in it, but keeps quiet or brief speech', () => {
    const clip = (amp: number, from = 0, to = 48000) =>
      Float32Array.from({ length: 48000 }, (_, i) => (i >= from && i < to ? amp * Math.sin(i / 20) : 0));
    expect(isSilentClip(clip(0), 48000)).toBe(true);
    expect(isSilentClip(clip(0.002), 48000)).toBe(true);
    expect(isSilentClip(clip(0.02), 48000)).toBe(false);
    expect(isSilentClip(clip(0.05, 20000, 24800), 48000)).toBe(false);
  });
});
