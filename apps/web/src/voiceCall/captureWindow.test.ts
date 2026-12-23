import { VOICE_CALL_ONSET_RATIO } from '@tierwyn/shared';
import { describe, expect, it } from 'vitest';
import { SampleRing } from './ringBuffer.js';
import { createVad, type VadEvent } from './vad.js';

const RATE = 16_000;
const FRAME_MS = 20;
const ROOM = 0.001;

/** Run [ms, amplitude] segments through the live VAD + ring pair, as useVoiceCall does. */
function capture(segments: [number, number][]) {
  const vad = createVad({
    onsetRatio: VOICE_CALL_ONSET_RATIO.high, silenceMs: 1400, minOnsetMs: 100, minVoicedMs: 600, preRollMs: 300, maxUtteranceSec: 30,
  });
  const ring = new SampleRing(65, RATE);
  const clips: { capped: boolean; samples: Float32Array }[] = [];
  let t = 5000; // the audio clock does not start at zero
  for (const [ms, amp] of segments) {
    for (let done = 0; done < ms; done += FRAME_MS) {
      const samples = new Float32Array(RATE * FRAME_MS / 1000).fill(amp);
      ring.push(t, samples);
      for (const e of vad.push({ t, rms: amp }) as VadEvent[]) {
        if (e.type === 'utteranceEnd') clips.push({ capped: Boolean(e.capped), samples: ring.slice(e.startT, e.endT) });
      }
      t += FRAME_MS;
    }
  }
  return clips;
}

/** Milliseconds of the clip recorded at this amplitude. */
const msAt = (clip: Float32Array, amp: number) =>
  clip.filter((s) => Math.abs(s - amp) < 1e-6).length * 1000 / RATE;

describe('captured audio window', () => {
  it.each([2000, 5000, 60_000])('a continuation after a %i ms pause holds its own speech, not the pause', (pause) => {
    const clips = capture([[1000, ROOM], [11_000, 0.05], [pause, ROOM], [14_000, 0.08], [2000, ROOM]]);
    expect(clips).toHaveLength(2);
    const next = clips[1]!.samples;
    expect(msAt(next, 0.05)).toBe(0);
    expect(msAt(next, 0.08)).toBeGreaterThanOrEqual(13_960);
    expect(msAt(next, ROOM)).toBeLessThanOrEqual(500); // pre-roll + tail pad
  });

  it('a capped utterance loses nothing between its segments', () => {
    const clips = capture([[1000, ROOM], [75_000, 0.05], [2000, ROOM]]);
    expect(clips.map((c) => c.capped)).toEqual([true, true, false]);
    const spoken = clips.reduce((sum, c) => sum + msAt(c.samples, 0.05), 0);
    expect(Math.abs(spoken - 75_000)).toBeLessThanOrEqual(40);
  });
});
