/**
 * Energy VAD with an adaptive noise floor.
 * Pure: feed `{ t, rms }` frames, receive onset / end events.
 * Times are milliseconds on a monotonic clock shared with the ring buffer.
 */

export type VadState = 'idle' | 'speaking' | 'pause';

/** Mic measurements at the moment speech was detected, for the call log. */
export interface VadOnset {
  /** Mean / peak RMS over the onset candidate. */
  rms: number;
  peak: number;
  floor: number;
  /** RMS the frames had to exceed (includes the playback boost). */
  threshold: number;
  /** TTS was playing. */
  tts: boolean;
  /** Ms since TTS last started (`tts`) or stopped; absent if it has not changed since calibration. */
  ttsMs?: number;
}

export type VadEvent =
  | { type: 'utteranceStart'; startT: number; onset: VadOnset }
  | { type: 'resumed' }
  | { type: 'tentativeEnd'; startT: number; endT: number }
  | { type: 'utteranceEnd'; startT: number; endT: number; capped?: true };

export interface VadConfig {
  /** RMS must exceed floor × this to start speech. */
  onsetRatio: number;
  /** RMS must drop below floor × this to leave speaking. Default 0.6 × onset. */
  offsetRatio?: number;
  silenceMs: number;
  /** Pause length that emits `tentativeEnd` (Phase 2 speculation). Default 300. */
  speculativeMs?: number;
  minOnsetMs: number;
  minVoicedMs: number;
  preRollMs: number;
  maxUtteranceSec: number;
  /** Multiply onset while TTS plays. Default 1.8. */
  playbackBoost?: number;
  /** Min voiced ms to barge in during playback. Default 250. */
  bargeInMinMs?: number;
  /** EMA time constant for the idle noise floor rising, ms. Default 3000. */
  floorTauMs?: number;
}

export interface VadFrame {
  t: number;
  rms: number;
}

const DEFAULT_SPECULATIVE_MS = 300;
const DEFAULT_PLAYBACK_BOOST = 1.8;
const DEFAULT_BARGE_IN_MS = 250;
const DEFAULT_FLOOR_TAU_MS = 3000;
const FLOOR_TAU_DOWN_MS = 300;
/** Hold the floor this long after TTS ends so the VAD is not hyper-sensitive right after a reply. */
const POST_PLAYBACK_FREEZE_MS = 600;
const FLOOR_MIN = 1e-5;
/** Consecutive voiced ms in pause before resetting the silence clock (ignores 20 ms clicks). */
const VOICED_DEBOUNCE_MS = 40;
/** Cumulative leaky voiced credit in pause needed to emit `resumed`. */
const PAUSE_RESUME_MS = 80;
/** Decay rate of resume credit per ms of unvoiced audio. */
const RESUME_LEAK = 0.5;
/** Tail pad added after the last voiced frame on utteranceEnd so trailing stops/fricatives survive. */
const TAIL_PAD_MS = 150;

export interface Vad {
  push(frame: VadFrame): VadEvent[];
  setPlayback(on: boolean): void;
  setMuted(on: boolean): void;
  reset(): void;
  getState(): VadState;
  getFloor(): number;
}

export function createVad(cfg: VadConfig): Vad {
  const offsetRatio = cfg.offsetRatio ?? cfg.onsetRatio * 0.6;
  const speculativeMs = cfg.speculativeMs ?? DEFAULT_SPECULATIVE_MS;
  const playbackBoost = cfg.playbackBoost ?? DEFAULT_PLAYBACK_BOOST;
  const bargeInMinMs = cfg.bargeInMinMs ?? DEFAULT_BARGE_IN_MS;
  const floorTauMs = cfg.floorTauMs ?? DEFAULT_FLOOR_TAU_MS;

  let state: VadState = 'idle';
  let noiseFloor = FLOOR_MIN;
  let frozenFloor = FLOOR_MIN;
  let playback = false;
  let floorFreezeUntil = 0;
  let playbackChangedT: number | null = null;
  let onsetSum = 0;
  let onsetPeak = 0;
  let onsetFrames = 0;
  let muted = false;
  let lastT = 0;
  let firstT: number | null = null;
  let calibrated = false;
  let onsetCandidateSince: number | null = null;
  let startT = 0;
  let lastVoicedT = 0;
  let voicedRun = 0;
  let resumeCredit = 0;
  let voicedMs = 0;
  let tentativeEmitted = false;
  let calibValues: number[] = [];
  const calibrateMs = 400;
  const calibrateMaxMs = 1000;

  function activeFloor(): number {
    if (playback || state !== 'idle') return Math.max(FLOOR_MIN, frozenFloor);
    return Math.max(FLOOR_MIN, noiseFloor);
  }

  function reset(): void {
    state = 'idle';
    onsetCandidateSince = null;
    lastVoicedT = 0;
    voicedRun = 0;
    resumeCredit = 0;
    voicedMs = 0;
    tentativeEmitted = false;
    lastT = 0;
    floorFreezeUntil = 0;
    playbackChangedT = null;
    firstT = null;
    calibrated = false;
    calibValues = [];
  }

  function push(frame: VadFrame): VadEvent[] {
    const events: VadEvent[] = [];
    if (muted) return events;

    const dt = lastT === 0 ? 20 : Math.max(0, frame.t - lastT);
    lastT = frame.t;

    if (firstT === null) firstT = frame.t;

    if (!calibrated) {
      if (frame.rms >= FLOOR_MIN) {
        calibValues.push(frame.rms);
      }
      const elapsed = frame.t - firstT;
      if (elapsed < calibrateMs || (calibValues.length === 0 && elapsed < calibrateMaxMs)) {
        return events;
      }
      if (calibValues.length > 0) {
        const sorted = calibValues.slice().sort((a, b) => a - b);
        noiseFloor = Math.max(FLOOR_MIN, sorted[Math.floor(sorted.length * 0.5)] ?? 0.01);
      } else {
        noiseFloor = 0.01;
      }
      frozenFloor = noiseFloor;
      calibrated = true;
      calibValues = [];
    } else if (frame.rms < FLOOR_MIN) {
      // Digital silence (mic switching, muted track) says nothing about the room. Following it
      // down would make plain room noise count as speech that never ends.
    } else if (!playback && frame.rms < noiseFloor) {
      // Asymmetric floor tracking: fall fast when not playing back TTS (or just after it).
      if (frame.t >= floorFreezeUntil) {
        const alphaDown = 1 - Math.exp(-dt / FLOOR_TAU_DOWN_MS);
        noiseFloor = Math.max(FLOOR_MIN, noiseFloor + alphaDown * (frame.rms - noiseFloor));
        frozenFloor = Math.min(frozenFloor, noiseFloor);
      }
    } else if (state === 'idle' && !playback) {
      // Rise slowly only when idle and not playing back TTS.
      const alphaUp = 1 - Math.exp(-dt / floorTauMs);
      noiseFloor = Math.max(FLOOR_MIN, noiseFloor + alphaUp * (frame.rms - noiseFloor));
      frozenFloor = noiseFloor;
    }

    const floor = activeFloor();
    const baseOnset = Math.max(0.003, floor * cfg.onsetRatio);
    const onset = baseOnset * (playback ? playbackBoost : 1);
    const offset = Math.max(0.0018, floor * offsetRatio);
    const minOnset = playback ? bargeInMinMs : cfg.minOnsetMs;

    switch (state) {
      case 'idle': {
        if (frame.rms > onset) {
          if (onsetCandidateSince === null) {
            onsetCandidateSince = frame.t;
            onsetSum = onsetPeak = onsetFrames = 0;
          }
          onsetSum += frame.rms;
          onsetPeak = Math.max(onsetPeak, frame.rms);
          onsetFrames++;
          if (frame.t - onsetCandidateSince >= minOnset) {
            startT = onsetCandidateSince - cfg.preRollMs;
            lastVoicedT = frame.t;
            voicedMs = minOnset;
            voicedRun = 0;
            resumeCredit = 0;
            state = 'speaking';
            onsetCandidateSince = null;
            tentativeEmitted = false;
            events.push({
              type: 'utteranceStart',
              startT,
              onset: {
                rms: onsetSum / onsetFrames,
                peak: onsetPeak,
                floor,
                threshold: onset,
                tts: playback,
                ...(playbackChangedT !== null ? { ttsMs: frame.t - playbackChangedT } : {}),
              },
            });
          }
        } else {
          onsetCandidateSince = null;
        }
        break;
      }
      case 'speaking': {
        voicedMs += dt;
        if (frame.t - startT >= cfg.maxUtteranceSec * 1000) {
          if (voicedMs >= cfg.minVoicedMs) {
            events.push({ type: 'utteranceEnd', startT, endT: frame.t, capped: true });
          }
          // Stay in speaking so the continuation is captured without a new onset.
          startT = frame.t;
          lastVoicedT = frame.t;
          voicedMs = 0;
          tentativeEmitted = false;
          onsetCandidateSince = null;
          break;
        }
        if (frame.rms < offset) {
          state = 'pause';
          voicedRun = 0;
          resumeCredit = 0;
          tentativeEmitted = false;
        } else {
          lastVoicedT = frame.t;
        }
        break;
      }
      case 'pause': {
        if (frame.rms > offset) {
          voicedRun += dt;
          resumeCredit += dt;
          if (voicedRun >= VOICED_DEBOUNCE_MS) {
            lastVoicedT = frame.t;
            voicedMs += dt;
            tentativeEmitted = false;
            if (lastVoicedT - startT >= cfg.maxUtteranceSec * 1000) {
              if (voicedMs >= cfg.minVoicedMs) {
                events.push({ type: 'utteranceEnd', startT, endT: frame.t, capped: true });
              }
              startT = frame.t;
              lastVoicedT = frame.t;
              voicedMs = 0;
              voicedRun = 0;
              resumeCredit = 0;
              tentativeEmitted = false;
              onsetCandidateSince = null;
              break;
            }
          }
          if (resumeCredit >= PAUSE_RESUME_MS) {
            events.push({ type: 'resumed' });
            state = 'speaking';
            voicedRun = 0;
            resumeCredit = 0;
            tentativeEmitted = false;
            break;
          }
        } else {
          voicedRun = 0;
          resumeCredit = Math.max(0, resumeCredit - dt * RESUME_LEAK);
        }
        const silentMs = frame.t - lastVoicedT;
        if (!tentativeEmitted && silentMs >= speculativeMs) {
          tentativeEmitted = true;
          events.push({ type: 'tentativeEnd', startT, endT: lastVoicedT });
        }
        if (silentMs >= cfg.silenceMs) {
          if (voicedMs >= cfg.minVoicedMs) {
            const endT = Math.min(frame.t, lastVoicedT + TAIL_PAD_MS);
            events.push({ type: 'utteranceEnd', startT, endT });
          }
          state = 'idle';
          voicedMs = 0;
          voicedRun = 0;
          resumeCredit = 0;
          onsetCandidateSince = null;
        }
        break;
      }
    }
    return events;
  }

  return {
    push,
    setPlayback(on: boolean) {
      // Transition only: the TTS queue reports "stopped" more than once.
      if (playback && !on) floorFreezeUntil = lastT + POST_PLAYBACK_FREEZE_MS;
      if (playback !== on && lastT > 0) playbackChangedT = lastT;
      playback = on;
    },
    setMuted(on: boolean) { muted = on; if (on) reset(); },
    reset,
    getState: () => state,
    getFloor: () => activeFloor(),
  };
}
