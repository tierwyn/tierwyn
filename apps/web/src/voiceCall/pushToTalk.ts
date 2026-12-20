/** Press/release → ring-buffer segment for push-to-talk. */

import type { VoiceCallInputMode } from '@tierwyn/shared';

export type { VoiceCallInputMode } from '@tierwyn/shared';

export const PTT_PRE_ROLL_MS = 300;
/** Match the VAD post path: skip slices shorter than ~100 ms. */
export const PTT_MIN_MS = 100;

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
