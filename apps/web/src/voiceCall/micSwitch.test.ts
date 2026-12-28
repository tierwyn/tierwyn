import { describe, expect, it } from 'vitest';
import { createSilenceWatch, micToReopen, switchMic } from './micSwitch.js';

const fakeStream = (log: string[]) =>
  ({ getTracks: () => [{ stop: () => log.push('stop') }] }) as unknown as MediaStream;

describe('switchMic', () => {
  it('releases the old mic before opening the chosen one', async () => {
    const log: string[] = [];
    const res = await switchMic(fakeStream(log), 'bt', {}, async (c) => {
      log.push(JSON.stringify(c.audio));
      return fakeStream(log);
    });
    expect(log).toEqual(['stop', '{"deviceId":{"exact":"bt"}}']);
    expect(res.failed).toBe(false);
  });

  it('falls back to the default mic so the call keeps hearing', async () => {
    const res = await switchMic(fakeStream([]), 'gone', {}, async (c) => {
      if ((c.audio as MediaTrackConstraints).deviceId) throw new Error('OverconstrainedError');
      return fakeStream([]);
    }, 0);
    expect(res.failed).toBe(true);
  });

  it('tries the chosen mic twice, since a headset may still be connecting', async () => {
    let tries = 0;
    const res = await switchMic(fakeStream([]), 'bt', {}, async () => {
      if (++tries === 1) throw new Error('NotReadableError');
      return fakeStream([]);
    }, 0);
    expect({ tries, failed: res.failed }).toEqual({ tries: 2, failed: false });
  });
});

describe('micToReopen', () => {
  const base = { wanted: 'bt', current: 'bt', dead: false, before: ['default', 'bt'], now: ['default', 'bt'] };
  it('leaves a working mic alone', () => {
    expect(micToReopen(base)).toBeNull();
    // The chosen mic is listed but could not be opened: no retry loop.
    expect(micToReopen({ ...base, current: 'default' })).toBeNull();
  });
  it('falls back to the default when the mic in use is unplugged', () => {
    expect(micToReopen({ ...base, now: ['default'] })).toBe('');
  });
  it('returns to the chosen mic when it comes back', () => {
    expect(micToReopen({ ...base, current: 'default', before: ['default'] })).toBe('bt');
  });
  it('reopens an ended track', () => {
    expect(micToReopen({ ...base, dead: true })).toBe('bt');
  });
});

describe('createSilenceWatch', () => {
  it('reports a dead mic once, then its return', () => {
    const watch = createSilenceWatch(100);
    const seen = [0, 0, 0, 0, 0, 0, 0, 0, 0.001, 0.001].map((rms, i) => watch(i * 20, rms));
    expect(seen.filter(Boolean)).toEqual(['lost', 'back']);
    expect(seen[5]).toBe('lost');
  });
});
