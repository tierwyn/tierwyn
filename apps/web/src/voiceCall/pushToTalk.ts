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
  if (!Number.isFinite(endT) || endT <= hold.pressT) return null;
  const minMs = opts?.minMs ?? PTT_MIN_MS;
  if (endT - hold.pressT < minMs) return null;
  const preRoll = opts?.preRollMs ?? PTT_PRE_ROLL_MS;
  return { startT: hold.pressT - preRoll, endT };
}

/** Loudest 20 ms frame below this is room noise. Speech with auto gain peaks well above it. */
const PTT_SILENT_RMS = 0.005; // ponytail: fixed threshold; use the VAD noise floor if quiet mics get dropped

/** Auto mode has the VAD to reject these; Whisper spends 10 s or more inventing words for silence. */
export function isSilentClip(samples: Float32Array, sampleRate: number): boolean {
  const frame = Math.max(1, Math.round(sampleRate * 0.02));
  for (let start = 0; start + frame <= samples.length; start += frame) {
    let sum = 0;
    for (let i = start; i < start + frame; i++) sum += samples[i]! * samples[i]!;
    if (Math.sqrt(sum / frame) >= PTT_SILENT_RMS) return false;
  }
  return true;
}
