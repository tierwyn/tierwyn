import { describe, it, expect } from 'vitest';
import type { NormalisedEvent, UsageLimitNotice } from '@tierwyn/shared';
import { activeUsageLimitEvent, usageLimitCopy } from './usageLimitCard.js';

const base: UsageLimitNotice = { profileId: 'p', label: 'Model A', outcome: 'manual' };
const notice = (n: Partial<UsageLimitNotice> = {}, seq = 1) => ({
  type: 'message', seq, ts: seq, sessionId: 's',
  payload: { chunk: '', spawnMarker: { kind: 'usage_limit', childConversationId: '', text: 't', usageLimit: { ...base, ...n } } },
}) as unknown as NormalisedEvent;
const ev = (type: string, payload: unknown = {}) => ({ type, seq: 9, ts: 9, sessionId: 's', payload }) as unknown as NormalisedEvent;

describe('activeUsageLimitEvent', () => {
  it('stays active until a later prompt or steer', () => {
    const n = notice();
    expect(activeUsageLimitEvent([ev('prompt'), n, ev('status')])).toBe(n);
    expect(activeUsageLimitEvent([n, ev('prompt')])).toBeUndefined();
    expect(activeUsageLimitEvent([n, ev('steer')])).toBeUndefined();
  });

  it('picks the newest of two', () => {
    const b = notice({ label: 'B' }, 2);
    expect(activeUsageLimitEvent([notice(), b])).toBe(b);
  });

  it('never counts a parent-side marker', () => {
    const parent = ev('message', { chunk: '', spawnMarker: { kind: 'usage_limit', childConversationId: 'c', text: 't' } });
    expect(activeUsageLimitEvent([parent])).toBeUndefined();
  });
});

describe('usageLimitCopy', () => {
  const at = 1_800_000_000_000;
  const time = new Date(at).toLocaleString();

  it.each([
    [{ outcome: 'switching', nextLabel: 'B', fireAtMs: at, attempt: 1, maxAttempts: 3 }, ['B', time, 'attempt 1 of 3']],
    [{ outcome: 'waiting', fireAtMs: at, attempt: 2, maxAttempts: 3 }, ['Waiting', time, 'attempt 2 of 3']],
    [{ outcome: 'gave_up', maxAttempts: 3 }, ['used up', '3']],
    [{ outcome: 'manual' }, ['not resumed automatically']],
  ] as const)('%o', (extra, parts) => {
    const copy = usageLimitCopy({ ...base, ...extra } as UsageLimitNotice);
    expect(copy.title).toBe('Model A reached its usage limit');
    for (const part of parts) expect(copy.body).toContain(part);
    expect(copy.body).not.toContain('Limit resets');
    expect(usageLimitCopy({ ...base, ...extra, resetsAt: at } as UsageLimitNotice).body).toContain(`Limit resets ${time}`);
  });
});
