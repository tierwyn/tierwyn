import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFlushTimer } from './flushTimer.js';
import { VoiceTurnQueue } from './turnQueue.js';
import { createVad } from './vad.js';

/** Auto-mode clips from [ms, rms] segments, with the default 30 s cap. */
function clips(segments: [number, number][]) {
  const vad = createVad({
    onsetRatio: 3, silenceMs: 1400, minOnsetMs: 100, minVoicedMs: 400, preRollMs: 300, maxUtteranceSec: 30,
  });
  const out: { audio: string; hold: boolean }[] = [];
  let t = 5000;
  for (const [ms, rms] of segments) {
    for (let done = 0; done < ms; done += 20, t += 20) {
      for (const e of vad.push({ t, rms })) {
        if (e.type === 'utteranceEnd') out.push({ audio: `clip-${out.length + 1}`, hold: Boolean(e.capped) });
      }
    }
  }
  return out;
}

describe('auto-mode continuation speech', () => {
  it.each([false, true])('every clip of a 75 s monologue is posted while a turn is in flight (tts playing: %s)', (tts) => {
    const spoken = clips([[1000, 0.001], [75_000, 0.05], [2000, 0.001]]);
    expect(spoken.map((c) => c.hold)).toEqual([true, true, false]);

    const q = new VoiceTurnQueue<string>();
    const first = q.offer('utterance', false);
    const posted = [spoken[0]!.audio];
    for (const c of spoken.slice(1)) {
      // Speech from an earlier turn may be playing: it must not cost us the clip in flight.
      expect(q.offer('utterance', tts).action).toBe('queue');
      q.enqueueAudio(c);
    }
    let token = first.token!;
    for (let next = q.finish(token); next?.kind === 'utterance'; next = q.finish(token)) {
      posted.push(next.item.audio);
      token = q.offer('utterance', false).token!;
    }
    expect(posted).toEqual(['clip-1', 'clip-2', 'clip-3']);
  });

  it('an utterance can be barged only after its decision arrived', () => {
    const q = new VoiceTurnQueue<string>();
    const { token } = q.offer('utterance', false);
    expect(q.holdsSpeech).toBe(true);
    q.markDecided(token! + 1); // some other turn
    expect(q.holdsSpeech).toBe(true);
    q.markDecided(token!);
    expect(q.holdsSpeech).toBe(false);
    expect(q.offer('utterance', true).action).toBe('barge');
    expect(q.holdsSpeech).toBe(true);
  });

  it('turns that carry no audio never block a barge', () => {
    for (const kind of ['hello', 'report', 'progress', 'btw', 'flush'] as const) {
      const q = new VoiceTurnQueue<string>();
      q.offer(kind, false);
      expect(q.holdsSpeech).toBe(false);
      expect(q.offer('utterance', true).action).toBe('barge');
    }
  });
});

describe('held first segment', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('waits while busy, then still sends', () => {
    const timer = createFlushTimer();
    const fired: string[] = [];
    let busy = true;
    timer.arm({ prefix: 'first thirty seconds', silenceMs: 1400, busy: () => busy, onFire: (p) => fired.push(p) });
    vi.advanceTimersByTime(20_000);
    expect(fired).toEqual([]);
    expect(timer.pending).toBe(true);
    busy = false;
    vi.advanceTimersByTime(4200);
    expect(fired).toEqual(['first thirty seconds']);
    expect(timer.pending).toBe(false);
  });

  it('cancel stops a waiting timer', () => {
    const timer = createFlushTimer();
    const fired: string[] = [];
    timer.arm({ prefix: 'x', silenceMs: 1400, busy: () => true, onFire: (p) => fired.push(p) });
    vi.advanceTimersByTime(5000);
    timer.cancel();
    vi.advanceTimersByTime(20_000);
    expect(fired).toEqual([]);
    expect(timer.pending).toBe(false);
  });
});

describe('useVoiceCall wiring', () => {
  const src = readFileSync(new URL('../useVoiceCall.ts', import.meta.url), 'utf8');
  const fn = (start: string, end: string) => {
    const i = src.indexOf(start);
    expect(i).toBeGreaterThan(-1);
    return src.slice(i, src.indexOf(end, i));
  };
  it('barge-in leaves an undecided utterance running', () => {
    const b = fn('const abortTurn = ', '\n  };');
    expect(b.indexOf('if (line.turnQueue.holdsSpeech) return')).toBeGreaterThan(-1);
    expect(b.indexOf('holdsSpeech')).toBeLessThan(b.indexOf('.abort()'));
    expect(fn("if (nd.t === 'decision')", 'waited =')).toContain('line.turnQueue.markDecided(token)');
  });
  it('new speech does not cancel the held segment, it only delays it', () => {
    expect(fn('const handleVad = ', 'handleVadRef.current = handleVad')).not.toContain('flushTimer.cancel');
    expect(fn('line.flushTimer.arm(', 'onFire:')).toContain('busy:');
  });
});
