import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { clampSendDelayMs, createSendWindow, isScratchThat } from './sendWindow.js';

describe('clampSendDelayMs', () => {
  it('defaults non-numeric and negative to 0 and caps at 5000', () => {
    expect(clampSendDelayMs(1500)).toBe(1500);
    expect(clampSendDelayMs(0)).toBe(0);
    expect(clampSendDelayMs(-1)).toBe(0);
    expect(clampSendDelayMs(9000)).toBe(5000);
    expect(clampSendDelayMs('nope')).toBe(0);
  });
});

describe('isScratchThat', () => {
  it('matches the cancel phrases', () => {
    expect(isScratchThat('scratch that')).toBe(true);
    expect(isScratchThat('Cancel.')).toBe(true);
    expect(isScratchThat('no wait')).toBe(true);
    expect(isScratchThat('stop that')).toBe(true);
  });

  it('does not match a later correction', () => {
    expect(isScratchThat('scratch that and run the tests')).toBe(false);
    expect(isScratchThat('please cancel the deploy')).toBe(false);
  });
});

describe('createSendWindow', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('fires onSend after delayMs', () => {
    const w = createSendWindow();
    const onSend = vi.fn();
    w.arm({ text: 'run the tests', reading: 're-run them', delayMs: 1500, onSend });
    expect(w.pending).toEqual({ text: 'run the tests', reading: 're-run them' });
    vi.advanceTimersByTime(1499);
    expect(onSend).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onSend).toHaveBeenCalledOnce();
    expect(onSend).toHaveBeenCalledWith({ text: 'run the tests', reading: 're-run them' });
    expect(w.pending).toBeNull();
  });

  it('cancel prevents the send', () => {
    const w = createSendWindow();
    const onSend = vi.fn();
    w.arm({ text: 'run the tests', delayMs: 1500, onSend });
    expect(w.cancel()).toBe(true);
    vi.advanceTimersByTime(5000);
    expect(onSend).not.toHaveBeenCalled();
    expect(w.cancel()).toBe(false);
  });

  it('pause holds the send past the window until flush or cancel', () => {
    const w = createSendWindow();
    const onSend = vi.fn();
    w.arm({ text: 'run the tests', delayMs: 1500, onSend });
    vi.advanceTimersByTime(500);
    expect(w.pause()).toBe(true);
    vi.advanceTimersByTime(5000);
    expect(onSend).not.toHaveBeenCalled();
    expect(w.cancel()).toBe(true); // "scratch that" decided
    vi.advanceTimersByTime(20_000);
    expect(onSend).not.toHaveBeenCalled();
  });

  it('pause releases on flush, or on the safety net', () => {
    const w = createSendWindow();
    const onSend = vi.fn();
    w.arm({ text: 'a', delayMs: 1500, onSend });
    w.pause();
    expect(w.flush()).toBe(true);
    expect(onSend).toHaveBeenCalledOnce();
    w.arm({ text: 'b', delayMs: 1500, onSend });
    w.pause(10_000);
    vi.advanceTimersByTime(9_999);
    expect(onSend).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(1);
    expect(onSend).toHaveBeenCalledTimes(2);
    expect(w.pause()).toBe(false);
  });

  it('delay 0 sends immediately', () => {
    const w = createSendWindow();
    const onSend = vi.fn();
    w.arm({ text: 'now', delayMs: 0, onSend });
    expect(onSend).toHaveBeenCalledOnce();
    expect(w.pending).toBeNull();
  });

  it('a newer arm flushes the previous pending send', () => {
    const w = createSendWindow();
    const first = vi.fn();
    const second = vi.fn();
    w.arm({ text: 'first', delayMs: 1500, onSend: first });
    w.arm({ text: 'second', delayMs: 1500, onSend: second });
    expect(first).toHaveBeenCalledOnce();
    expect(first).toHaveBeenCalledWith({ text: 'first' });
    expect(second).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1500);
    expect(second).toHaveBeenCalledOnce();
  });
});
