import { describe, expect, it } from 'vitest';
import { switchMic } from './micSwitch.js';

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
    });
    expect(res.failed).toBe(true);
  });
});
