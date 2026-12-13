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
