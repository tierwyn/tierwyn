import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VoiceTurnQueue } from './turnQueue.js';
import { startTurnWatchdog, TURN_STALL_MS } from './turnWatchdog.js';

describe('startTurnWatchdog', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('releases a turn whose response never arrives, so the queued press is sent', async () => {
    const q = new VoiceTurnQueue<string>();
    const { token } = q.offer('utterance', false);
    expect(q.offer('utterance', false).action).toBe('queue');
    q.enqueueAudio({ audio: 'second press' });

    const ac = new AbortController();
    const dog = startTurnWatchdog(ac);
    const turn = new Promise<void>((_, reject) => {
      ac.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    }).catch(() => undefined).then(() => { dog.stop(); return q.finish(token!); });

    await vi.advanceTimersByTimeAsync(TURN_STALL_MS);
    expect(await turn).toEqual({ kind: 'utterance', item: { audio: 'second press', durationSec: undefined } });
    expect(dog.stalled).toBe(true);
    expect(q.inFlightKind).toBeNull();
  });

  it('does not cut a slow turn that keeps sending lines', () => {
    const ac = new AbortController();
    const dog = startTurnWatchdog(ac);
    vi.advanceTimersByTime(TURN_STALL_MS - 1);
    dog.touch();
    vi.advanceTimersByTime(TURN_STALL_MS - 1);
    expect(ac.signal.aborted).toBe(false);
  });

  it('stop() disarms it, and an ordinary abort is not a stall', () => {
    const ac = new AbortController();
    const dog = startTurnWatchdog(ac);
    ac.abort();
    dog.stop();
    vi.advanceTimersByTime(TURN_STALL_MS * 2);
    expect(dog.stalled).toBe(false);
  });
});
