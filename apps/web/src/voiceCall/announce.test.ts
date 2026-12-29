import { describe, expect, it } from 'vitest';
import { spokenFriendly } from '../speak.js';
import { IDLE_TURN_WATCH } from './turnWatch.js';
import type { HeldCall } from './heldCalls.js';
import {
  announcementText,
  announceChime,
  canAnnounce,
  nextAnnouncement,
  replyGuarded,
  settleAnnouncement,
  type QuietInput,
} from './announce.js';

function row(id: string, patch?: Partial<HeldCall>): HeldCall {
  return {
    callId: 'call-' + id,
    conversationId: id,
    title: id,
    fact: null,
    replay: false,
    watch: IDLE_TURN_WATCH,
    news: null,
    btwIds: [],
    ...patch,
  };
}

const news = (at: number, tries = 0) => ({ at, tries });

describe('announce', () => {
  it('picks approvals, then errors, answers, finished; oldest first', () => {
    const pick = (...r: HeldCall[]) => nextAnnouncement(r)?.conversationId ?? null;
    expect(pick(row('f', { fact: 'finished', news: news(1) }), row('p', { fact: 'approval', news: news(9) }))).toBe('p');
    expect(pick(row('n', { fact: 'answer', news: news(1) }), row('e', { fact: 'error', news: news(9) }))).toBe('e');
    expect(pick(row('f', { fact: 'finished', news: news(1) }), row('n', { fact: 'answer', news: news(9) }))).toBe('n');
    expect(pick(row('x', { fact: 'finished', news: news(5) }), row('y', { fact: 'finished', news: news(3) }))).toBe('y');
    expect(pick(row('a', { fact: 'finished' }), row('b', { replay: true }))).toBeNull();
  });
  it('survives speech clean-up, even when the title is only an id', () => {
    const say = (title: string) => spokenFriendly(announcementText(row('a', { title, fact: 'finished' }), [], () => undefined));
    expect(say('Fix apps/web/src/report.tsx')).toMatch(/report.* has an update for you\.$/);
    expect(say('1e03ee1d-d6a2-4a47-8b2a-1234567890ab')).toContain('has an update for you');
  });
  it('uses the exact copy', () => {
    const say = (fact: HeldCall['fact']) => announcementText(row('a', { title: 'Billing refactor', fact }), [], () => undefined);
    expect(say('approval')).toBe('Billing refactor needs your approval.');
    expect(say('error')).toBe('Billing refactor hit an error.');
    expect(say('answer')).toBe('Billing refactor has an answer for you.');
    expect(say('finished')).toBe('Billing refactor has an update for you.');
  });
  it('adds the project only when two open calls share a name', () => {
    const r = row('a', { title: 'Fix the flaky login test today', fact: 'finished' });
    const twin = { conversationId: 'b', title: 'fix the flaky login test again' };
    const project = (id: string) => (id === 'a' ? 'Web' : 'API');
    expect(announcementText(r, [twin], project)).toBe('Fix the flaky login test in Web has an update for you.');
    expect(announcementText(r, [{ conversationId: 'b', title: 'Other' }], project)).toBe('Fix the flaky login test has an update for you.');
    expect(announcementText(r, [twin], () => undefined)).toBe('Fix the flaky login test has an update for you.');
  });
  it('waits for a quiet line', () => {
    const quiet: QuietInput = { synced: true, speaking: false, turnInFlight: false, vadIdle: true, pttHeld: false, sendPending: false, prefix: '', confirming: false, sinceSoundMs: 2000, waitedMs: 0 };
    expect(canAnnounce(quiet)).toBe(true);
    const busy: Array<Partial<QuietInput>> = [
      { synced: false }, { speaking: true }, { turnInFlight: true }, { vadIdle: false }, { pttHeld: true },
      { sendPending: true }, { prefix: 'and' }, { confirming: true },
    ];
    for (const b of busy) expect(canAnnounce({ ...quiet, ...b, waitedMs: 120_000 })).toBe(false);
    expect(canAnnounce({ ...quiet, sinceSoundMs: 1999 })).toBe(false);
    expect(canAnnounce({ ...quiet, sinceSoundMs: 0, waitedMs: 60_000 })).toBe(true);
  });
  it('clears after playing, retries once after a cut, and never loses newer news', () => {
    const rows = [row('a', { fact: 'finished', news: news(5) })];
    expect(settleAnnouncement(rows, 'a', 5, 'played')[0]).toMatchObject({ fact: 'finished', news: null });
    const once = settleAnnouncement(rows, 'a', 5, 'cut');
    expect(once[0]!.news).toEqual({ at: 5, tries: 1 });
    expect(settleAnnouncement(once, 'a', 5, 'cut')[0]!.news).toBeNull();
    expect(settleAnnouncement(rows, 'a', 5, 'unheard')).toBe(rows);
    expect(settleAnnouncement(rows, 'a', 4, 'played')).toBe(rows);
  });
  it('guards replies during and for 10 s after', () => {
    expect(replyGuarded({ announcing: true, endedAt: null, now: 0 })).toBe(true);
    expect(replyGuarded({ announcing: false, endedAt: 1000, now: 11_000 })).toBe(true);
    expect(replyGuarded({ announcing: false, endedAt: 1000, now: 11_001 })).toBe(false);
    expect(replyGuarded({ announcing: false, endedAt: null, now: 0 })).toBe(false);
  });
  it('the chime is a short WAV', () => {
    const c = announceChime();
    expect(c.type).toBe('audio/wav');
    expect(c.size).toBeLessThan(16_000);
  });
});
