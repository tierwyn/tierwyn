import { describe, expect, it } from 'vitest';
import { createVad, type VadConfig, type VadEvent, type VadFrame } from './vad.js';

const cfg: VadConfig = {
  onsetRatio: 2.8,
  silenceMs: 700,
  minOnsetMs: 100,
  minVoicedMs: 400,
  preRollMs: 300,
  maxUtteranceSec: 30,
};

function frames(rms: number[], start = 0, dt = 20): VadFrame[] {
  return rms.map((value, i) => ({ t: start + i * dt, rms: value }));
}

function collect(vad: ReturnType<typeof createVad>, seq: VadFrame[]): VadEvent[] {
  const out: VadEvent[] = [];
  for (const f of seq) out.push(...vad.push(f));
  return out;
}

/** Idle RMS that settles the floor near `idle`, then `n` voiced frames. */
function settleThen(idle: number, voiced: number, voicedCount: number, start = 0): VadFrame[] {
  const settle = frames(Array(120).fill(idle), start); // 2.4 s
  const last = settle[settle.length - 1]!.t + 20;
  const voice = frames(Array(voicedCount).fill(voiced), last);
  return [...settle, ...voice];
}

describe('createVad', () => {
  it('stamps onset with pre-roll after minOnsetMs', () => {
    const vad = createVad(cfg);
    const seq = settleThen(0.01, 0.1, 8); // 160 ms voiced
    const ev = collect(vad, seq);
    const start = ev.find((e) => e.type === 'utteranceStart');
    expect(start).toBeDefined();
    if (start?.type !== 'utteranceStart') return;
    const firstVoice = seq.find((f) => f.rms > 0.05)!;
    expect(start.startT).toBe(firstVoice.t - 300);
  });

  it('drops a short blip below minOnsetMs', () => {
    const vad = createVad(cfg);
    const seq = [
      ...settleThen(0.01, 0.1, 2), // 40 ms
      ...frames(Array(20).fill(0.01), 10_000),
    ];
    expect(collect(vad, seq).some((e) => e.type === 'utteranceStart')).toBe(false);
  });

  it('resumes from pause only after 120 ms above offset', () => {
    const vad = createVad(cfg);
    const idle = settleThen(0.01, 0.1, 25);
    const afterVoice = idle[idle.length - 1]!.t + 20;
    const pause = frames(Array(10).fill(0.005), afterVoice); // 200 ms
    collect(vad, [...idle, ...pause]);
    expect(vad.getState()).toBe('pause');
    const t0 = pause[pause.length - 1]!.t + 20;
    const spike = frames(Array(2).fill(0.1), t0); // 40 ms
    expect(collect(vad, spike).some((e) => e.type === 'resumed')).toBe(false);
    expect(vad.getState()).toBe('pause');
    const held = frames(Array(6).fill(0.1), spike[spike.length - 1]!.t + 20); // +120 ms
    expect(collect(vad, held).some((e) => e.type === 'resumed')).toBe(true);
    expect(vad.getState()).toBe('speaking');
  });

  it('merges a pause/resume before silenceMs', () => {
    const vad = createVad(cfg);
    const idle = settleThen(0.01, 0.1, 25); // 500 ms voiced after settle
    const afterVoice = idle[idle.length - 1]!.t + 20;
    const pause = frames(Array(10).fill(0.005), afterVoice); // 200 ms
    const resume = frames(Array(10).fill(0.1), pause[pause.length - 1]!.t + 20);
    const ev = collect(vad, [...idle, ...pause, ...resume]);
    expect(ev.some((e) => e.type === 'resumed')).toBe(true);
    expect(ev.some((e) => e.type === 'utteranceEnd')).toBe(false);
  });

  it('emits utteranceEnd after silenceMs of pause', () => {
    const vad = createVad(cfg);
    const idle = settleThen(0.01, 0.1, 25);
    const afterVoice = idle[idle.length - 1]!.t + 20;
    const pause = frames(Array(40).fill(0.005), afterVoice); // 800 ms
    const ev = collect(vad, [...idle, ...pause]);
    const end = ev.find((e) => e.type === 'utteranceEnd');
    expect(end).toBeDefined();
    if (end?.type !== 'utteranceEnd') return;
    expect(end.endT).toBeGreaterThan(end.startT);
  });

  it('drops an utterance shorter than minVoicedMs', () => {
    const vad = createVad(cfg);
    const idle = settleThen(0.01, 0.1, 8); // ~160 ms voiced
    const afterVoice = idle[idle.length - 1]!.t + 20;
    const pause = frames(Array(40).fill(0.005), afterVoice);
    const ev = collect(vad, [...idle, ...pause]);
    expect(ev.some((e) => e.type === 'utteranceStart')).toBe(true);
    expect(ev.some((e) => e.type === 'utteranceEnd')).toBe(false);
  });

  it('cuts at maxUtteranceSec with capped:true and stays speaking', () => {
    const vad = createVad({ ...cfg, maxUtteranceSec: 1 });
    const idle = settleThen(0.01, 0.1, 5);
    const startT = idle[idle.length - 1]!.t + 20;
    const long = frames(Array(60).fill(0.1), startT); // 1.2 s more
    const ev = collect(vad, [...idle, ...long]);
    const end = ev.find((e) => e.type === 'utteranceEnd');
    expect(end).toEqual(expect.objectContaining({ type: 'utteranceEnd', capped: true }));
    expect(vad.getState()).toBe('speaking');
  });

  it('captures a continuation after the cap without a new onset', () => {
    const vad = createVad({ ...cfg, maxUtteranceSec: 1 });
    const idle = settleThen(0.01, 0.1, 5);
    const t0 = idle[idle.length - 1]!.t + 20;
    const long = frames(Array(80).fill(0.1), t0);
    const all = [...idle, ...long];
    const ev1: VadEvent[] = [];
    let idx = 0;
    for (; idx < all.length; idx++) {
      ev1.push(...vad.push(all[idx]!));
      if (ev1.some((e) => e.type === 'utteranceEnd' && e.capped)) break;
    }
    expect(ev1.some((e) => e.type === 'utteranceEnd' && e.capped)).toBe(true);
    expect(vad.getState()).toBe('speaking');
    expect(ev1.filter((e) => e.type === 'utteranceStart')).toHaveLength(1);

    const more = frames(Array(25).fill(0.1), all[idx]!.t + 20); // 500 ms, under cap
    const pause = frames(Array(40).fill(0.005), more[more.length - 1]!.t + 20);
    const ev2 = collect(vad, [...more, ...pause]);
    const ends = ev2.filter((e) => e.type === 'utteranceEnd');
    expect(ends).toHaveLength(1);
    expect('capped' in ends[0]!).toBe(false);
    expect(ev2.some((e) => e.type === 'utteranceStart')).toBe(false);
    expect(vad.getState()).toBe('idle');
  });

  it('raises onset and requires 250 ms during playback barge-in', () => {
    const vad = createVad(cfg);
    const settle = settleThen(0.01, 0.01, 1);
    collect(vad, settle);
    vad.setPlayback(true);
    const t0 = settle[settle.length - 1]!.t + 20;
    const short = frames(Array(8).fill(0.1), t0); // 160 ms — enough off-playback, not during
    expect(collect(vad, short).some((e) => e.type === 'utteranceStart')).toBe(false);
    const long = frames(Array(20).fill(0.2), short[short.length - 1]!.t + 20); // 400 ms
    expect(collect(vad, long).some((e) => e.type === 'utteranceStart')).toBe(true);
  });

  it('freezes the noise floor while speaking', () => {
    const vad = createVad(cfg);
    const idle = settleThen(0.01, 0.1, 20);
    collect(vad, idle);
    expect(vad.getState()).toBe('speaking');
    const floor = vad.getFloor();
    collect(vad, frames(Array(50).fill(0.9), idle[idle.length - 1]!.t + 20));
    expect(vad.getFloor()).toBeCloseTo(floor, 5);
  });

  it('does not treat ambient noise as speech after a silent first frame', () => {
    const vad = createVad(cfg);
    const evs: VadEvent[] = [];
    for (let i = 0; i < 3000; i++) {
      const t = i * 20;
      const rms = i < 1 ? 0 : 0.01 * (0.9 + 0.2 * Math.random());
      for (const e of vad.push({ t, rms })) {
        if (e.type !== 'tentativeEnd') evs.push(e);
      }
    }
    expect(evs.some((e) => e.type === 'utteranceStart')).toBe(false);
  });

  it('emits tentativeEnd at speculativeMs', () => {
    const vad = createVad(cfg);
    const idle = settleThen(0.01, 0.1, 25);
    const afterVoice = idle[idle.length - 1]!.t + 20;
    const pause = frames(Array(20).fill(0.005), afterVoice); // 400 ms
    const ev = collect(vad, [...idle, ...pause]);
    const tent = ev.find((e) => e.type === 'tentativeEnd');
    expect(tent).toBeDefined();
  });
});
