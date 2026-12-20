import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createFlushTimer, flushDelayMs } from './flushTimer.js';

describe('flushDelayMs', () => {
  it('is max(4000, 3 × silenceMs)', () => {
    expect(flushDelayMs(1400)).toBe(4200);
    expect(flushDelayMs(2000)).toBe(6000);
    expect(flushDelayMs(500)).toBe(4000);
    expect(flushDelayMs(400)).toBe(4000);
  });
});

describe('createFlushTimer', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('fires with the trimmed prefix after the delay', () => {
    const t = createFlushTimer();
    const onFire = vi.fn();
    t.arm({ prefix: '  run the tests and  ', silenceMs: 1400, onFire });
    expect(t.pending).toBe(true);
    vi.advanceTimersByTime(4199);
    expect(onFire).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onFire).toHaveBeenCalledOnce();
    expect(onFire).toHaveBeenCalledWith('run the tests and');
    expect(t.pending).toBe(false);
  });

  it('never fires with an empty prefix', () => {
    const t = createFlushTimer();
    const onFire = vi.fn();
    t.arm({ prefix: '', silenceMs: 1400, onFire });
    expect(t.pending).toBe(false);
    t.arm({ prefix: '   \n\t  ', silenceMs: 1400, onFire });
    expect(t.pending).toBe(false);
    vi.advanceTimersByTime(10_000);
    expect(onFire).not.toHaveBeenCalled();
  });

  it('cancel on speech/mute/hangup prevents the fire', () => {
    const t = createFlushTimer();
    const onFire = vi.fn();
    t.arm({ prefix: 'and then', silenceMs: 1400, onFire });
    t.cancel();
    expect(t.pending).toBe(false);
    vi.advanceTimersByTime(10_000);
    expect(onFire).not.toHaveBeenCalled();
  });

  it('re-arming cancels the previous timer', () => {
    const t = createFlushTimer();
    const first = vi.fn();
    const second = vi.fn();
    t.arm({ prefix: 'first', silenceMs: 1400, onFire: first });
    vi.advanceTimersByTime(1000);
    t.arm({ prefix: 'second', silenceMs: 1400, onFire: second });
    vi.advanceTimersByTime(4200);
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledOnce();
    expect(second).toHaveBeenCalledWith('second');
  });
});
