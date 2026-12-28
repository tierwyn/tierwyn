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

  it('resumes from pause on choppy syllables via leaky credit, not on a lone 40 ms blip', () => {
    const vad = createVad(cfg);
    const idle = settleThen(0.01, 0.1, 25);
    const afterVoice = idle[idle.length - 1]!.t + 20;
    const pause = frames(Array(10).fill(0.005), afterVoice); // 200 ms
    collect(vad, [...idle, ...pause]);
    expect(vad.getState()).toBe('pause');

    // A lone 40 ms blip followed by silence decays back to zero and does not resume.
    const t0 = pause[pause.length - 1]!.t + 20;
    const lone = [
      ...frames([0.1, 0.1], t0), // 40 ms on
      ...frames(Array(6).fill(0.005), t0 + 40), // 120 ms off (credit decays to 0)
    ];
    expect(collect(vad, lone).some((e) => e.type === 'resumed')).toBe(false);
    expect(vad.getState()).toBe('pause');

    // Choppy syllables: 40 ms on / 20 ms off × 4 accumulates leaky credit to >= 80 ms.
    const t1 = lone[lone.length - 1]!.t + 20;
    const choppyRms: number[] = [];
    for (let i = 0; i < 4; i++) choppyRms.push(0.1, 0.1, 0.005);
    let resumedAtSpeaking = false;
    for (const f of frames(choppyRms, t1)) {
      const ev = vad.push(f);
      if (ev.some((e) => e.type === 'resumed')) {
        resumedAtSpeaking = vad.getState() === 'speaking';
      }
    }
    expect(resumedAtSpeaking).toBe(true);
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

  it('reports mic levels and playback timing with the onset', () => {
    const vad = createVad(cfg);
    const settle = settleThen(0.01, 0.01, 1);
    collect(vad, settle);
    vad.setPlayback(true);
    const t0 = settle[settle.length - 1]!.t;
    const ev = collect(vad, frames([...Array(10).fill(0.01), ...Array(20).fill(0.2)], t0 + 20));
    const start = ev.find((e) => e.type === 'utteranceStart');
    if (start?.type !== 'utteranceStart') throw new Error('no onset');
    expect(start.onset.tts).toBe(true);
    expect(start.onset.ttsMs).toBe(480); // 220 ms to the first loud frame + 260 ms candidate
    expect(start.onset.rms).toBeCloseTo(0.2);
    expect(start.onset.peak).toBeCloseTo(0.2);
    expect(start.onset.threshold).toBeCloseTo(start.onset.floor * 2.8 * 1.8);
  });

  it('does not raise the floor while speaking', () => {
    const vad = createVad(cfg);
    const idle = settleThen(0.01, 0.1, 20);
    collect(vad, idle);
    expect(vad.getState()).toBe('speaking');
    const floor = vad.getFloor();
    collect(vad, frames(Array(50).fill(0.9), idle[idle.length - 1]!.t + 20));
    expect(vad.getFloor()).toBeLessThanOrEqual(floor + 1e-6);
  });

  it('short syllables in a pause reset the silence clock and stay inside the slice', () => {
    const vad = createVad(cfg);
    const voiced = settleThen(0.01, 0.1, 25); // 500 ms voiced
    const t1 = voiced[voiced.length - 1]!.t + 20;
    const quiet1 = frames(Array(25).fill(0.005), t1); // 500 ms quiet
    const t2 = quiet1[quiet1.length - 1]!.t + 20;
    const blip = frames(Array(3).fill(0.1), t2); // 60 ms voiced blip
    const blipEndT = blip[blip.length - 1]!.t;
    const t3 = blipEndT + 20;
    const quiet2 = frames(Array(30).fill(0.005), t3); // 600 ms quiet
    const ev1 = collect(vad, [...voiced, ...quiet1, ...blip, ...quiet2]);
    expect(ev1.some((e) => e.type === 'utteranceEnd')).toBe(false);

    const t4 = quiet2[quiet2.length - 1]!.t + 20;
    const quiet3 = frames(Array(10).fill(0.005), t4); // +200 ms quiet
    const ev2 = collect(vad, quiet3);
    const end = ev2.find((e) => e.type === 'utteranceEnd');
    expect(end).toBeDefined();
    if (end?.type !== 'utteranceEnd') return;
    expect(end.endT).toBeGreaterThanOrEqual(blipEndT);
  });

  it('ignores a single 20 ms click during pause (does not reset silence clock)', () => {
    const vad = createVad(cfg);
    const voiced = settleThen(0.01, 0.1, 25); // 500 ms voiced
    const lastVoicedT = voiced[voiced.length - 1]!.t;
    const t1 = lastVoicedT + 20;
    const quiet1 = frames(Array(25).fill(0.005), t1); // 500 ms quiet
    const t2 = quiet1[quiet1.length - 1]!.t + 20;
    const click = frames([0.1], t2); // 20 ms single-frame click
    const t3 = click[click.length - 1]!.t + 20;
    const quiet2 = frames(Array(15).fill(0.005), t3); // 300 ms more quiet -> 820 ms since lastVoicedT
    const ev = collect(vad, [...voiced, ...quiet1, ...click, ...quiet2]);
    const end = ev.find((e) => e.type === 'utteranceEnd');
    expect(end).toBeDefined();
    if (end?.type !== 'utteranceEnd') return;
    expect(end.endT).toBe(lastVoicedT + 150);
  });

  it('adds a 150 ms tail pad after the last voiced frame on utteranceEnd', () => {
    const vad = createVad(cfg);
    const voiced = settleThen(0.01, 0.1, 25);
    const lastVoicedT = voiced[voiced.length - 1]!.t;
    const pause = frames(Array(40).fill(0.005), lastVoicedT + 20);
    const ev = collect(vad, [...voiced, ...pause]);
    const end = ev.find((e) => e.type === 'utteranceEnd');
    expect(end).toBeDefined();
    if (end?.type !== 'utteranceEnd') return;
    expect(end.endT).toBe(lastVoicedT + 150);
  });

  it('uses median calibration so an initial loud burst does not poison the floor', () => {
    const vad = createVad(cfg);
    // 100 ms at 0.2 (5 frames) + 300 ms at 0.01 (15 frames) + 1 frame to close 400 ms window
    const calib = frames([...Array(5).fill(0.2), ...Array(16).fill(0.01)], 0);
    collect(vad, calib);
    expect(vad.getFloor()).toBeLessThan(0.02);
    const t0 = calib[calib.length - 1]!.t + 20;
    const voice = frames(Array(8).fill(0.05), t0); // 160 ms at 0.05
    expect(collect(vad, voice).some((e) => e.type === 'utteranceStart')).toBe(true);
  });

  it('calibrates to the ambient level, not to brief quiet dips', () => {
    const vad = createVad(cfg);
    collect(vad, frames([...Array(7).fill(0.001), ...Array(14).fill(0.01)]));
    expect(vad.getFloor()).toBeCloseTo(0.01, 5);
  });

  it('holds the noise floor for 600 ms after playback ends, then lets it fall', () => {
    const vad = createVad(cfg);
    const settle = settleThen(0.01, 0.01, 1);
    collect(vad, settle);
    vad.setPlayback(true);
    const t0 = settle[settle.length - 1]!.t + 20;
    collect(vad, frames(Array(10).fill(0.01), t0));
    const floor = vad.getFloor();
    vad.setPlayback(false);
    const quiet = frames(Array(60).fill(0.001), t0 + 200); // 1.2 s
    collect(vad, quiet.slice(0, 15));
    vad.setPlayback(false); // a repeated "stopped" must not extend the hold
    collect(vad, quiet.slice(15, 29));
    expect(vad.getFloor()).toBe(floor);
    collect(vad, quiet.slice(29, 45)); // 900 ms: 300 ms past the hold
    expect(vad.getFloor()).toBeLessThan(floor * 0.6);
  });

  it('lowers the noise floor during quiet pause frames inside an utterance', () => {
    const vad = createVad(cfg);
    const highFloor = settleThen(0.05, 0.5, 25); // calibrate at 0.05, speak at 0.5
    collect(vad, highFloor);
    expect(vad.getState()).toBe('speaking');
    const floorBefore = vad.getFloor();
    expect(floorBefore).toBeGreaterThan(0.04);

    const t0 = highFloor[highFloor.length - 1]!.t + 20;
    const quietPause = frames(Array(15).fill(0.005), t0); // 300 ms quiet in pause
    collect(vad, quietPause);
    expect(vad.getState()).toBe('pause');
    expect(vad.getFloor()).toBeLessThan(floorBefore);
  });

  it('caps perpetual noise blips in pause at maxUtteranceSec', () => {
    const vad = createVad({ ...cfg, maxUtteranceSec: 30 });
    const voiced = settleThen(0.01, 0.1, 25); // 500 ms voiced
    let t = voiced[voiced.length - 1]!.t + 20;
    const blips: VadFrame[] = [];
    // 60 ms blip (3 frames) every 300 ms (3 on + 12 off) for 35 s
    const cycles = Math.ceil(35_000 / 300);
    for (let c = 0; c < cycles; c++) {
      for (let i = 0; i < 3; i++) { blips.push({ t, rms: 0.1 }); t += 20; }
      for (let i = 0; i < 12; i++) { blips.push({ t, rms: 0.005 }); t += 20; }
    }
    const ev = collect(vad, [...voiced, ...blips]);
    const capped = ev.find((e) => e.type === 'utteranceEnd' && e.capped);
    expect(capped).toBeDefined();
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

  it('still ends an utterance after a stretch of digital silence in a normally noisy room', () => {
    const vad = createVad(cfg);
    const seq = frames([
      ...Array(150).fill(0.004), ...Array(100).fill(0), ...Array(100).fill(0.004), // room, mic switch, room
      ...Array(60).fill(0.05), ...Array(60).fill(0.004), // speech, room
    ]);
    const ev = collect(vad, seq).filter((e) => e.type === 'utteranceStart' || e.type === 'utteranceEnd');
    expect(ev.map((e) => e.type)).toEqual(['utteranceStart', 'utteranceEnd']);
  });
});
