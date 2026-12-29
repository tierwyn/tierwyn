import { describe, expect, it } from 'vitest';
import { createCallLine } from './callLine.js';
import {
  answerHeld,
  CALLS_KEY,
  heldLabel,
  holdLine,
  loadCalls,
  pickupFor,
  planCallPress,
  saveCalls,
  stepHeldCalls,
  type HeldCall,
} from './heldCalls.js';
import { IDLE_TURN_WATCH } from './turnWatch.js';
import type { AgentStatus } from '@tierwyn/shared';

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

function steps(r: HeldCall, inputs: Array<{ statuses: Record<string, AgentStatus>; synced: boolean; now: number }>): Array<HeldCall['fact']> {
  let rows = [r];
  return inputs.map((i) => {
    rows = stepHeldCalls(rows, i);
    return rows[0]!.fact;
  });
}

const storeMap = new Map<string, string>();
const store: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> = {
  getItem: (k) => storeMap.get(k) ?? null,
  setItem: (k, v) => { storeMap.set(k, v); },
  removeItem: (k) => { storeMap.delete(k); },
};

const s = (st: AgentStatus | null, synced = true): { statuses: Record<string, AgentStatus>; synced: boolean; now: number } =>
  ({ statuses: st ? { a: st } : {}, synced, now: 0 });

describe('heldCalls', () => {
  it('derives facts from status changes', () => {
    expect(steps(row('a'), [s('running'), s('done')])).toEqual([null, 'finished']);
    expect(steps(row('a'), [s('running'), s('error')])).toEqual([null, 'error']);
    expect(steps(row('a'), [s('waiting'), s('waiting'), s('running'), s('done')])).toEqual(['approval', 'approval', null, 'finished']);
    expect(steps(row('a'), [s('error')])).toEqual([null]);
  });
  it('a socket drop is not "finished"', () => {
    expect(steps(row('a'), [s('running'), s(null, false), s('running')])).toEqual([null, null, null]);
    expect(steps(row('a'), [s('running'), s(null, false), s('done')])).toEqual([null, null, 'finished']);
    expect(steps(row('a'), [s('waiting'), s(null, false)])).toEqual(['approval', 'approval']);
  });
  it('returns the same array when nothing changed', () => {
    const rows = [row('a')];
    expect(stepHeldCalls(rows, s('done'))).toBe(rows);
  });
  it('plans a Call press', () => {
    const p = (conversationId: string, lineConversationId: string | null, held: HeldCall[], starting = false) =>
      planCallPress({ conversationId, lineConversationId, held, starting });
    expect(p('a', 'a', [])).toBe('hangup');
    expect(p('b', null, [], true)).toBe('hangup');
    expect(p('b', 'a', [])).toBe('start');
    expect(p('b', 'a', [row('b')])).toBe('resume');
    expect(p('c', 'a', [row('b'), row('c')])).toBe('resume');
    expect(p('d', 'a', [row('b'), row('c')])).toBe('full');
    expect(p('d', null, [row('a'), row('b'), row('c')])).toBe('full');
  });
  it('picks up with a replay only when a report was never spoken', () => {
    expect(pickupFor(row('a', { heardTs: 9 }))).toEqual({ ifFresh: true, heardTs: 9 });
    expect(pickupFor(row('a', { heardTs: 9, replay: true }))).toEqual({ replay: true });
  });
  it('holding never asks for a re-read; an unspoken report leaves the cursor to the server', () => {
    const l = createCallLine({ callId: 'x', conversationId: 'a', title: 'A' });
    l.lastSpokenMsgTs = 9;
    expect(pickupFor(holdLine(l))).toEqual({ ifFresh: true, heardTs: 9 });
    const token = l.turnQueue.offer('utterance', false).token!;
    expect(pickupFor(holdLine(l))).toEqual({ ifFresh: true, heardTs: 9 });
    l.turnQueue.enqueueReport();
    expect(pickupFor(holdLine(l))).toEqual({ ifFresh: true });
    expect(l.turnQueue.finish(token)).toEqual({ kind: 'report' });
    l.turnQueue.offer('report', false);
    // The cursor moved when the report was posted, not when it was spoken.
    expect(pickupFor(holdLine(l))).toEqual({ ifFresh: true });
  });
  it('a refresh keeps every call: the line returns as a held row to rejoin', () => {
    storeMap.clear();
    saveCalls(store, { callId: 'call-a', conversationId: 'a', title: 'A' }, [row('b', { fact: 'finished' })]);
    const got = loadCalls(store);
    expect(got.held.map((r) => r.callId).sort()).toEqual(['call-a', 'call-b']);
    expect(got.rejoin).toBe('a');
    expect(got.held.find((r) => r.callId === 'call-b')!.fact).toBe('finished');
  });
  it('ignores corrupt storage', () => {
    for (const raw of ['{', 'null', '{"held":5}', '{"held":[{"callId":1}]}']) {
      expect(loadCalls({ getItem: () => raw, removeItem: () => {} })).toEqual({ held: [], rejoin: null });
    }
  });
  it('labels facts', () => {
    expect(heldLabel(row('a', { fact: 'approval' }))).toBe('Needs approval');
    expect(heldLabel(row('a', { fact: 'error' }))).toBe('Hit an error');
    expect(heldLabel(row('a', { fact: 'finished' }))).toBe('Has an update');
    expect(heldLabel(row('a', { replay: true }))).toBe('Has an update');
    expect(heldLabel(row('a'))).toBe('On hold');
  });

  describe('news', () => {
    const step = (rows: HeldCall[], st: AgentStatus | null, now: number, x: { synced?: boolean; onScreen?: string } = {}) =>
      stepHeldCalls(rows, { statuses: st ? { a: st } : {}, synced: x.synced ?? true, now, onScreen: x.onScreen });
    const running = { sawRunning: true, gap: false };

    it('a new fact makes news once', () => {
      const a = step([row('a', { watch: running })], 'waiting', 5);
      expect(a[0]!.news).toEqual({ at: 5, tries: 0 });
      expect(step(a, 'waiting', 9)).toBe(a);
    });
    it('the same fact again is new news', () => {
      let rows = step([row('a', { watch: running })], 'done', 5);
      rows = step(rows.map((r) => ({ ...r, news: null })), 'running', 6);
      expect(step(rows, 'done', 7)[0]).toMatchObject({ fact: 'finished', news: { at: 7, tries: 0 } });
    });
    it('news goes stale when the approval is given or the agent starts again; the badge follows phase 1', () => {
      const waiting = step([row('a', { watch: running })], 'waiting', 5);
      expect(step(waiting, 'running', 6)[0]).toMatchObject({ fact: null, news: null });
      const done = step([row('a', { watch: running })], 'done', 5);
      expect(step(done, 'running', 6)[0]).toMatchObject({ fact: 'finished', news: null });
    });
    it('opening the chat clears the news, not the badge', () => {
      const done = step([row('a', { watch: running })], 'done', 5);
      expect(step(done, 'done', 6, { onScreen: 'a' })[0]).toMatchObject({ fact: 'finished', news: null });
      expect(step(done, 'done', 6, { onScreen: 'b' })).toBe(done);
    });
    it('opening the chat before resuming still leaves a pickup report to speak', () => {
      const held = step([row('a', { watch: running, heardTs: 3 })], 'done', 5);
      const viewed = step(held, 'done', 6, { onScreen: 'a' })[0]!;
      expect(pickupFor(viewed)).toEqual({ ifFresh: true, heardTs: 3 });
    });
    it('a socket drop makes no news', () => {
      expect(step([row('a', { watch: running })], null, 5, { synced: false })[0]!.news).toBeNull();
    });
    it('an approval already spoken on the line is not repeated after hold', () => {
      const l = createCallLine({ callId: 'x', conversationId: 'a', title: 'a' });
      l.spokenInteraction = 'req-1';
      const held = holdLine(l);
      expect(step([held], 'waiting', 5)[0]).toMatchObject({ fact: 'approval', news: null });
      expect(step([held], 'running', 5)[0]!.fact).toBeNull();
    });
    it('an answer makes news but never hides an approval', () => {
      const rows = [row('a', { btwIds: ['q'] })];
      expect(answerHeld(rows, 'q', 5)[0]).toMatchObject({ fact: 'answer', news: { at: 5, tries: 0 }, btwIds: ['q'] });
      expect(answerHeld(rows, 'other', 5)).toBe(rows);
      expect(answerHeld([row('a', { btwIds: ['q'], fact: 'approval' })], 'q', 5)[0]!.fact).toBe('approval');
    });
    it('hold keeps unanswered questions; storage round-trips both fields and accepts phase 1 rows', () => {
      const l = createCallLine({ callId: 'x', conversationId: 'a', title: 'a' });
      l.pendingBtw.add('q');
      expect(holdLine(l).btwIds).toEqual(['q']);
      saveCalls(store, null, [row('a', { fact: 'finished', news: { at: 5, tries: 1 }, btwIds: ['q'] })]);
      expect(loadCalls(store).held[0]).toMatchObject({ news: { at: 5, tries: 1 }, btwIds: ['q'] });
      store.setItem(CALLS_KEY, JSON.stringify({ line: null, held: [{ callId: 'c', conversationId: 'a', title: 'a', fact: 'finished' }] }));
      expect(loadCalls(store).held[0]).toMatchObject({ news: null, btwIds: [] });
    });
  });
});
