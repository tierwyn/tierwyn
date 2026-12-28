import { describe, expect, it } from 'vitest';
import { sendWithReconnect } from './reconnect.js';

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const lost = () => json(404, { error: 'no active call', code: 'call_lost' });

/** Plays the given outcomes in order and records what happened. */
function run(outcomes: (() => Response)[], o: { reopen?: () => Promise<void>; tries?: number; signal?: AbortSignal } = {}) {
  const log: string[] = [];
  const result = sendWithReconnect({
    send: async () => { log.push('send'); return outcomes.shift()!(); },
    reopen: async () => { log.push('reopen'); await o.reopen?.(); },
    onLost: () => log.push('lost'),
    signal: o.signal ?? new AbortController().signal,
    waitMs: 0,
    tries: o.tries,
  });
  return { log, result };
}

describe('sendWithReconnect', () => {
  it('waits out a restart, reopens the call and sends the same turn again', async () => {
    const { log, result } = run([
      () => new Response('', { status: 500 }),
      () => { throw new TypeError('Failed to fetch'); },
      lost,
      () => json(200, {}),
    ]);
    expect((await result).status).toBe(200);
    expect(log).toEqual(['send', 'lost', 'send', 'lost', 'send', 'reopen', 'send']);
  });

  it('does not reopen a call that was ended, e.g. taken over by another device', async () => {
    const { log, result } = run([() => json(404, { error: 'no active call' })]);
    expect((await result).status).toBe(404);
    expect(log).toEqual(['send']);
  });

  it("passes the API's own errors through", async () => {
    const { log, result } = run([() => json(500, { error: 'internal error' })]);
    expect((await result).status).toBe(500);
    expect(log).toEqual(['send']);
  });

  it('gives up with a readable message', async () => {
    const down = () => new Response('', { status: 500 });
    await expect(run([down, down], { tries: 2 }).result).rejects.toThrow('Could not reach the server');
  });

  it('stops when the operator hangs up', async () => {
    const ac = new AbortController();
    const { log, result } = run([() => { ac.abort(); return new Response('', { status: 500 }); }], { signal: ac.signal });
    await expect(result).rejects.toMatchObject({ name: 'AbortError' });
    expect(log).toEqual(['send']);
  });
});
