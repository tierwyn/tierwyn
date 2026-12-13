import { describe, it, expect } from 'vitest';
import { SessionManager } from './sessionManager.js';
import type { NormalisedEvent } from '@tierwyn/shared';

const err = (message: string) =>
  ({ type: 'error', payload: { message }, sessionId: 's', seq: 1, ts: 1 }) as unknown as NormalisedEvent;

function decorate(record: unknown, ev: NormalisedEvent): NormalisedEvent | null {
  const mgr = new SessionManager({ broadcast: () => {} });
  return (mgr as unknown as { decorateStreamEvent(r: unknown, e: NormalisedEvent): NormalisedEvent | null })
    .decorateStreamEvent(record, ev);
}

const rec = (bridge?: { turnDenied(): string[] }) => ({
  abortController: new AbortController(),
  ...(bridge ? { superBridge: bridge } : {}),
});

describe('blocked-host error suffix', () => {
  it('appends turn-denied hosts for bridged sessions, capped at 10', () => {
    const hosts = Array.from({ length: 12 }, (_, i) => `h${i}.example.com`);
    const out = decorate(rec({ turnDenied: () => hosts }), err('boom')) as { payload: { message: string } };
    expect(out.payload.message).toContain('boom\n(network: blocked h0.example.com');
    expect(out.payload.message).toContain('h9.example.com');
    expect(out.payload.message).not.toContain('h10.example.com');
    expect(out.payload.message).toContain('sandbox allowlist');
  });

  it('leaves non-bridged and no-denial errors unchanged', () => {
    const e = err('boom');
    expect(decorate(rec(), e)).toBe(e);
    expect(decorate(rec({ turnDenied: () => [] }), e)).toBe(e);
  });
});

describe('turn-denied reset on steered/adopted turns', () => {
  it('drainAndCombine on a queued follow-up resets the bridge', async () => {
    const mgr = new SessionManager({ broadcast: () => {} });
    const m = mgr as unknown as {
      sessions: Map<string, unknown>;
      persistAndBroadcast(): void;
      mintTokenStub(): null;
      pullNextSteer(id: string): Promise<unknown>;
    };
    let resets = 0;
    m.persistAndBroadcast = () => {};
    m.mintTokenStub = () => null;
    m.sessions.set('s1', {
      id: 's1', conversationId: 'c1', agentType: 'x', steerQueue: [
        { id: 'q1', type: 'queue', text: 'next', ts: 1 },
      ],
      attachmentTempFiles: [],
      superBridge: { turnDenied: () => ['a.example.com'], resetTurnDenied: () => { resets++; } },
    });
    await m.pullNextSteer('s1');
    expect(resets).toBe(1);
  });

  it('mid-turn steer does not reset', async () => {
    const mgr = new SessionManager({ broadcast: () => {} });
    const m = mgr as unknown as {
      sessions: Map<string, unknown>;
      persistAndBroadcast(): void;
      mintTokenStub(): null;
      pullNextSteer(id: string): Promise<unknown>;
    };
    let resets = 0;
    m.persistAndBroadcast = () => {};
    m.mintTokenStub = () => null;
    m.sessions.set('s1', {
      id: 's1', conversationId: 'c1', agentType: 'x', steerQueue: [
        { id: 'q1', type: 'steer', text: 'nudge', ts: 1 },
      ],
      attachmentTempFiles: [],
      superBridge: { turnDenied: () => [], resetTurnDenied: () => { resets++; } },
    });
    await m.pullNextSteer('s1');
    expect(resets).toBe(0);
  });
});
