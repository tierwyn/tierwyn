import { readFileSync } from 'node:fs';
import { VOICE_CALL_DEFAULTS } from '@tierwyn/shared';
import { describe, it, expect } from 'vitest';
import {
  PTT_LOCK_SWIPE_PX,
  PTT_MIN_MS,
  PTT_PRE_ROLL_MS,
  PTT_SEGMENT_MS,
  beginPtt,
  endPtt,
  hasSpeech,
  isActivateTarget,
  isTypingTarget,
  normaliseInputMode,
  pttAction,
  pttRelease,
  spaceStartsPtt,
  stepRecording,
  swipedToLock,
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
});

describe('pttAction: hold, swipe up to lock, then send or cancel', () => {
  const held = { pressT: 1000 };
  const locked = { pressT: 1000, locked: true };

  it('releasing an unlocked hold sends, as before', () => {
    expect(pttAction(held, 'release')).toBe('send');
  });

  it('a locked recording ignores the release and only ends on send or cancel', () => {
    expect(pttAction(held, 'lock')).toBe('lock');
    expect(pttAction(locked, 'release')).toBeNull();
    expect(pttAction(locked, 'lock')).toBeNull();
    expect(pttAction(locked, 'send')).toBe('send');
    expect(pttAction(locked, 'cancel')).toBe('discard');
  });

  it('nothing happens without a recording (muted press, double tap on send)', () => {
    for (const e of ['lock', 'release', 'send', 'cancel'] as const) expect(pttAction(null, e)).toBeNull();
  });

  it('locks on an upward swipe past the threshold, not on drift, sideways or down', () => {
    expect(swipedToLock(500, 500 - PTT_LOCK_SWIPE_PX)).toBe(true);
    expect(swipedToLock(500, 500 - PTT_LOCK_SWIPE_PX + 1)).toBe(false);
    expect(swipedToLock(500, 600)).toBe(false);
  });

  it('the longest segment fits the server upload limit (2 MB of 16 kHz PCM16) and the 65 s ring', () => {
    const sec = PTT_SEGMENT_MS / 1000 + 1 + PTT_PRE_ROLL_MS / 1000;
    expect(sec).toBeLessThan(65);
    expect(sec * 16000 * 2 + 44).toBeLessThan(2 * 1024 * 1024);
  });
});

describe('pttRelease: a mouse click or key tap locks, a hold still sends', () => {
  const held = { pressT: 1000 };
  it('a click shorter than the minimum clip locks', () => {
    expect(pttRelease(held, 1000 + PTT_MIN_MS - 1, true)).toBe('lock');
    expect(pttRelease(held, 1000, true)).toBe('lock');
  });
  it('a longer mouse or key hold sends on release', () => {
    expect(pttRelease(held, 1000 + PTT_MIN_MS, true)).toBe('send');
  });
  it('a touch tap, a lost pointer or a window blur never locks', () => {
    expect(pttRelease(held, 1100, false)).toBe('send');
  });
  it('ignores releases without a hold, or once locked', () => {
    expect(pttRelease(null, 1100, true)).toBeNull();
    expect(pttRelease({ ...held, locked: true }, 1100, true)).toBeNull();
  });
});

describe('stepRecording: 60 s segments up to three minutes', () => {
  /** Drive the 20 ms audio clock the way the worklet does; returns every clip. */
  const run = (ms: number, locked = true, limitSec = VOICE_CALL_DEFAULTS.lockRecordLimitSec) => {
    const T0 = 5000;
    let hold: { pressT: number; segT?: number; locked?: boolean } | null = { pressT: T0, locked };
    const clips: { from: number; to: number; hold: boolean }[] = [];
    let t = T0;
    for (; hold && t <= T0 + ms; t += 20) {
      const act = stepRecording(hold, t, limitSec);
      if (!act) continue;
      const seg = endPtt(hold, t)!;
      clips.push({ from: seg.startT - T0, to: seg.endT - T0, hold: act === 'segment' });
      hold = act === 'segment' ? { ...hold, segT: t } : null;
    }
    if (hold) {
      const seg = endPtt(hold, T0 + ms)!;
      clips.push({ from: seg.startT - T0, to: seg.endT - T0, hold: false });
    }
    return clips;
  };

  it('under 60 s it is one ordinary clip', () => {
    expect(run(59_900)).toEqual([{ from: -300, to: 59_900, hold: false }]);
  });

  it('segments join with no gap and no overlap, and only the last one is a turn', () => {
    expect(run(130_000)).toEqual([
      { from: -300, to: 60_000, hold: true },
      { from: 60_000, to: 120_000, hold: true },
      { from: 120_000, to: 130_000, hold: false },
    ]);
  });

  it('a custom limit moves the auto-send, not the 60 s segments', () => {
    expect(run(200_000, true, 45)).toEqual([{ from: -300, to: 45_000, hold: false }]);
    expect(run(200_000, true, 90)).toEqual([
      { from: -300, to: 60_000, hold: true },
      { from: 60_000, to: 90_000, hold: false },
    ]);
    expect(run(700_000, true, 600).map((c) => c.hold)).toEqual([...Array(9).fill(true), false]);
  });

  it('sends itself at 3:00 by default', () => {
    expect(run(200_000)).toEqual([
      { from: -300, to: 60_000, hold: true },
      { from: 60_000, to: 120_000, hold: true },
      { from: 120_000, to: 180_000, hold: false },
    ]);
  });

  it('a long unlocked hold is segmented too, but only the release sends it', () => {
    expect(run(190_000, false).map((c) => c.hold)).toEqual([true, true, true, false]);
  });

  it('a send just after a boundary still closes the recording', () => {
    expect(endPtt({ pressT: 0, segT: 60_000 }, 60_020)).toEqual({ startT: 60_000, endT: 60_020 });
    expect(endPtt({ pressT: 0, segT: 60_000 }, 60_000)).toBeNull();
  });
});

describe('hasSpeech', () => {
  const SR = 48000;
  /** Repeatable noise at a given RMS, with optional louder bursts [fromMs, toMs, rms]. */
  const audio = (ms: number, rms: number, bursts: [number, number, number][] = []) => {
    let seed = 7;
    return Float32Array.from({ length: (ms * SR) / 1000 }, (_, i) => {
      seed = (seed * 16807) % 2147483647;
      const t = (i * 1000) / SR;
      const level = bursts.find(([a, b]) => t >= a && t < b)?.[2] ?? rms;
      return (seed / 2147483647 - 0.5) * Math.sqrt(12) * level;
    });
  };

  it('rejects a hold with only room noise, however loud the room is', () => {
    for (const rms of [0, 0.002, 0.008, 0.03]) {
      expect(hasSpeech(audio(1300, rms), audio(8000, rms), SR)).toBe(false);
    }
  });

  it('rejects the thud of pressing the button', () => {
    expect(hasSpeech(audio(1300, 0.004, [[300, 360, 0.1]]), audio(8000, 0.004), SR)).toBe(false);
  });

  it('keeps one quick word, even a quiet one or in a noisy room', () => {
    expect(hasSpeech(audio(800, 0.002, [[400, 560, 0.015]]), audio(8000, 0.002), SR)).toBe(true);
    expect(hasSpeech(audio(800, 0.01, [[400, 560, 0.04]]), audio(8000, 0.01), SR)).toBe(true);
  });

  it('keeps speech when the operator was already talking before the press', () => {
    const talking = audio(8000, 0.003, [[500, 3500, 0.05], [4000, 7500, 0.05]]);
    expect(hasSpeech(audio(2000, 0.003, [[0, 1800, 0.05]]), talking, SR)).toBe(true);
  });

  it('keeps speech at the start of a call, with no history yet', () => {
    expect(hasSpeech(audio(1500, 0.003, [[400, 1300, 0.05]]), new Float32Array(0), SR)).toBe(true);
  });
});
