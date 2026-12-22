/** Press/release → ring-buffer segment for push-to-talk. */

import type { VoiceCallInputMode } from '@tierwyn/shared';

export type { VoiceCallInputMode } from '@tierwyn/shared';

export const PTT_PRE_ROLL_MS = 300;
/** Shorter is a tap, not speech; Whisper can spend 10 s inventing words for it. */
export const PTT_MIN_MS = 250;

export function normaliseInputMode(raw: unknown): VoiceCallInputMode {
  return raw === 'push' ? 'push' : 'auto';
}

export function toggleInputMode(current: VoiceCallInputMode): VoiceCallInputMode {
  return current === 'push' ? 'auto' : 'push';
}

export interface TypingTarget {
  tagName?: string;
  isContentEditable?: boolean;
  role?: string | null;
}

export function isTypingTarget(target: TypingTarget | null | undefined): boolean {
  if (!target) return false;
  const tag = (target.tagName ?? '').toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (target.isContentEditable) return true;
  const role = target.role ?? '';
  return role === 'textbox' || role === 'searchbox' || role === 'combobox';
}

export function isActivateTarget(target: TypingTarget | null | undefined): boolean {
  if (!target) return false;
  const tag = (target.tagName ?? '').toUpperCase();
  if (tag === 'BUTTON' || tag === 'A' || tag === 'SUMMARY') return true;
  const role = target.role ?? '';
  return role === 'button' || role === 'switch' || role === 'tab' || role === 'link';
}

export function spaceStartsPtt(opts: {
  key: string;
  repeat?: boolean;
  typing: boolean;
  activate?: boolean;
}): boolean {
  if (opts.key !== ' ' && opts.key !== 'Spacebar') return false;
  if (opts.repeat || opts.typing || opts.activate) return false;
  return true;
}

export interface PttHold {
  pressT: number;
  /** Swiped up or clicked: capture continues after the release, until send or cancel. */
  locked?: boolean;
  /** Start of the current segment; unset until the first one has been posted. */
  segT?: number;
}

/** Upward finger travel that locks a held recording. */
export const PTT_LOCK_SWIPE_PX = 48;
/**
 * Longest single clip: the ring keeps 65 s and an upload may be 2 MB.
 * ponytail: cuts on the clock, so a word can be split; cut at the quietest
 * frame of the last few seconds if that shows up in transcripts.
 */
export const PTT_SEGMENT_MS = 60_000;

/** What a recording owes at audio time `t`: post a held segment, send itself, or nothing. */
export function stepRecording(hold: PttHold, t: number, limitSec: number): 'segment' | 'send' | null {
  if (hold.locked && t - hold.pressT >= limitSec * 1000) return 'send';
  return t - (hold.segT ?? hold.pressT) >= PTT_SEGMENT_MS ? 'segment' : null;
}

export function swipedToLock(startY: number, y: number): boolean {
  return startY - y >= PTT_LOCK_SWIPE_PX;
}

/** held → (lock) → locked; release ends only an unlocked hold. Null = ignore. */
export function pttAction(
  hold: PttHold | null,
  event: 'lock' | 'release' | 'send' | 'cancel',
): 'lock' | 'send' | 'discard' | null {
  if (!hold) return null;
  if (event === 'send') return 'send';
  if (event === 'cancel') return 'discard';
  if (hold.locked) return null;
  return event === 'lock' ? 'lock' : 'send';
}

/**
 * A mouse click or key tap is too short to be a clip, so it locks instead: the
 * desktop counterpart of the swipe. Anything longer is a hold and sends.
 */
export function pttRelease(hold: PttHold | null, t: number | null, tapLocks: boolean): 'lock' | 'send' | null {
  const tap = tapLocks && hold != null && t != null && t - hold.pressT < PTT_MIN_MS;
  const act = pttAction(hold, tap ? 'lock' : 'release');
  return act === 'discard' ? null : act;
}

export interface PttSegment {
  startT: number;
  endT: number;
}

export function beginPtt(pressT: number): PttHold | null {
  if (!Number.isFinite(pressT)) return null;
  return { pressT };
}

export function endPtt(
  hold: PttHold | null,
  endT: number,
  opts?: { preRollMs?: number; minMs?: number },
): PttSegment | null {
  if (!hold) return null;
  if (!Number.isFinite(endT) || endT <= (hold.segT ?? hold.pressT)) return null;
  if (hold.segT != null) return { startT: hold.segT, endT };
  const minMs = opts?.minMs ?? PTT_MIN_MS;
  if (endT - hold.pressT < minMs) return null;
  const preRoll = opts?.preRollMs ?? PTT_PRE_ROLL_MS;
  return { startT: hold.pressT - preRoll, endT };
}

/** Frames this far above the room level count as speech. */
const SPEECH_RATIO = 2;
const SPEECH_MIN_RMS = 0.005;
/** A brisk "yes" or "stop" is 100 to 300 ms of voiced audio; a button thud is under 80. */
const SPEECH_MIN_MS = 100;
/** How much audio before the clip to judge the room level from. */
export const SPEECH_HISTORY_MS = 8000;

function frameLevels(samples: Float32Array, frame: number): number[] {
  const out: number[] = [];
  for (let start = 0; start + frame <= samples.length; start += frame) {
    let sum = 0;
    for (let i = start; i < start + frame; i++) sum += samples[i]! * samples[i]!;
    out.push(Math.sqrt(sum / frame));
  }
  return out;
}

/**
 * Is there anything worth transcribing? Auto mode has the VAD for this. Whisper
 * can spend 10 s inventing words for room noise, so check before posting.
 * ponytail: energy only, so a loud breath or cough still passes; a speech model
 * would be the next step.
 */
export function hasSpeech(clip: Float32Array, before: Float32Array, sampleRate: number): boolean {
  const frame = Math.max(1, Math.round(sampleRate * 0.02));
  const levels = frameLevels(clip, frame);
  const all = [...frameLevels(before, frame), ...levels].sort((a, b) => a - b);
  // The quietest tenth is the room, even if someone was talking throughout.
  const room = all[Math.floor(all.length * 0.1)] ?? 0;
  const threshold = Math.max(SPEECH_MIN_RMS, room * SPEECH_RATIO);
  return levels.filter((l) => l >= threshold).length * 20 >= SPEECH_MIN_MS;
}
