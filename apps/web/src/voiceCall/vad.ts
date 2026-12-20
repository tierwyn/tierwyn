/**
 * Energy VAD with an adaptive noise floor.
 * Pure: feed `{ t, rms }` frames, receive onset / end events.
 * Times are milliseconds on a monotonic clock shared with the ring buffer.
 */

export type VadState = 'idle' | 'speaking' | 'pause';

export type VadEvent =
  | { type: 'utteranceStart'; startT: number }
  | { type: 'resumed' }
  | { type: 'tentativeEnd'; startT: number; endT: number }
  | { type: 'utteranceEnd'; startT: number; endT: number; capped?: true };

export interface VadConfig {
  /** RMS must exceed floor × this to start speech. */
  onsetRatio: number;
  /** RMS must drop below floor × this to leave speaking. Default 0.7 × onset. */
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
  /** EMA time constant for the idle noise floor, ms. Default 2000. */
  floorTauMs?: number;
}

export interface VadFrame {
  t: number;
  rms: number;
}

const DEFAULT_SPECULATIVE_MS = 300;
const DEFAULT_PLAYBACK_BOOST = 1.8;
const DEFAULT_BARGE_IN_MS = 250;
const DEFAULT_FLOOR_TAU_MS = 2000;
const FLOOR_MIN = 1e-5;
/** Pause → speaking when rms stays above offset for this long. */
const PAUSE_RESUME_MS = 120;

export interface Vad {
  push(frame: VadFrame): VadEvent[];
  setPlayback(on: boolean): void;
  setMuted(on: boolean): void;
  reset(): void;
  getState(): VadState;
  getFloor(): number;
}

export function createVad(cfg: VadConfig): Vad {
  const offsetRatio = cfg.offsetRatio ?? cfg.onsetRatio * 0.7;
  const speculativeMs = cfg.speculativeMs ?? DEFAULT_SPECULATIVE_MS;
  const playbackBoost = cfg.playbackBoost ?? DEFAULT_PLAYBACK_BOOST;
  const bargeInMinMs = cfg.bargeInMinMs ?? DEFAULT_BARGE_IN_MS;
  const floorTauMs = cfg.floorTauMs ?? DEFAULT_FLOOR_TAU_MS;

  let state: VadState = 'idle';
  let noiseFloor = FLOOR_MIN;
  let frozenFloor = FLOOR_MIN;
  let playback = false;
  let muted = false;
  let lastT = 0;
  let firstT: number | null = null;
  let calibrated = false;
  let onsetCandidateSince: number | null = null;
  let startT = 0;
  let pauseSince = 0;
  let resumeSince: number | null = null;
  let voicedMs = 0;
  let tentativeEmitted = false;
  let calibSum = 0;
  let calibN = 0;
  const calibrateMs = 400;
  const calibrateMaxMs = 1000;

  function activeFloor(): number {
    if (playback || state !== 'idle') return Math.max(FLOOR_MIN, frozenFloor);
    return Math.max(FLOOR_MIN, noiseFloor);
  }

  function reset(): void {
    state = 'idle';
    onsetCandidateSince = null;
    resumeSince = null;
    voicedMs = 0;
    tentativeEmitted = false;
    lastT = 0;
    firstT = null;
    calibrated = false;
    calibSum = 0;
    calibN = 0;
  }

  function push(frame: VadFrame): VadEvent[] {
    const events: VadEvent[] = [];
    if (muted) return events;

    const dt = lastT === 0 ? 20 : Math.max(0, frame.t - lastT);
    lastT = frame.t;

    if (firstT === null) firstT = frame.t;

    if (!calibrated) {
      if (frame.rms >= FLOOR_MIN) {
        calibSum += frame.rms;
        calibN += 1;
      }
      const elapsed = frame.t - firstT;
      if (elapsed < calibrateMs || (calibN === 0 && elapsed < calibrateMaxMs)) {
        return events;
      }
      noiseFloor = calibN > 0
        ? Math.max(FLOOR_MIN, calibSum / calibN)
        : 0.01;
      frozenFloor = noiseFloor;
      calibrated = true;
    } else if (state === 'idle' && !playback) {
      const alpha = 1 - Math.exp(-dt / floorTauMs);
      noiseFloor = Math.max(FLOOR_MIN, noiseFloor + alpha * (frame.rms - noiseFloor));
      frozenFloor = noiseFloor;
    }

    const floor = activeFloor();
    const onset = floor * cfg.onsetRatio * (playback ? playbackBoost : 1);
    const offset = floor * offsetRatio;
    const minOnset = playback ? bargeInMinMs : cfg.minOnsetMs;

    switch (state) {
      case 'idle': {
        if (frame.rms > onset) {
          if (onsetCandidateSince === null) onsetCandidateSince = frame.t;
          if (frame.t - onsetCandidateSince >= minOnset) {
            startT = onsetCandidateSince - cfg.preRollMs;
            voicedMs = minOnset;
            state = 'speaking';
            onsetCandidateSince = null;
            tentativeEmitted = false;
            events.push({ type: 'utteranceStart', startT });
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
          voicedMs = 0;
          tentativeEmitted = false;
          onsetCandidateSince = null;
          break;
        }
        if (frame.rms < offset) {
          state = 'pause';
          pauseSince = frame.t;
          resumeSince = null;
          tentativeEmitted = false;
        }
        break;
      }
      case 'pause': {
        if (frame.rms > offset) {
          if (resumeSince === null) resumeSince = frame.t;
          if (frame.t - resumeSince >= PAUSE_RESUME_MS) {
            events.push({ type: 'resumed' });
            state = 'speaking';
            resumeSince = null;
            tentativeEmitted = false;
            break;
          }
        } else {
          resumeSince = null;
        }
        const pauseMs = frame.t - pauseSince;
        if (!tentativeEmitted && pauseMs >= speculativeMs) {
          tentativeEmitted = true;
          events.push({ type: 'tentativeEnd', startT, endT: pauseSince });
        }
        if (pauseMs >= cfg.silenceMs) {
          if (voicedMs >= cfg.minVoicedMs) {
            events.push({ type: 'utteranceEnd', startT, endT: pauseSince });
          }
          state = 'idle';
          voicedMs = 0;
          onsetCandidateSince = null;
          resumeSince = null;
        }
        break;
      }
    }
    return events;
  }

  return {
    push,
    setPlayback(on: boolean) { playback = on; },
    setMuted(on: boolean) { muted = on; if (on) reset(); },
    reset,
    getState: () => state,
    getFloor: () => activeFloor(),
  };
}
