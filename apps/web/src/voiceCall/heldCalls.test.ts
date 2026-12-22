import { describe, expect, it } from 'vitest';
import { createCallLine } from './callLine.js';
import {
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
    ...patch,
  };
}

function steps(r: HeldCall, inputs: Array<{ statuses: Record<string, AgentStatus>; synced: boolean }>): Array<HeldCall['fact']> {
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

const s = (st: AgentStatus | null, synced = true): { statuses: Record<string, AgentStatus>; synced: boolean } =>
  ({ statuses: st ? { a: st } : {}, synced });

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
  it('picks up with a replay only when speech was cut off', () => {
    expect(pickupFor(row('a', { heardTs: 9 }))).toEqual({ ifFresh: true, heardTs: 9 });
    expect(pickupFor(row('a', { heardTs: 9, replay: true }))).toEqual({ replay: true });
  });
  it('holding marks a replay while speaking or mid-turn', () => {
    const l = createCallLine({ callId: 'x', conversationId: 'a', title: 'A' });
    expect(holdLine(l, false).replay).toBe(false);
    expect(holdLine(l, true).replay).toBe(true);
    l.turnQueue.offer('report', false);
    expect(holdLine(l, false).replay).toBe(true);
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
    expect(heldLabel(row('a', { fact: 'finished' }))).toBe('Finished');
    expect(heldLabel(row('a', { replay: true }))).toBe('Has an update');
    expect(heldLabel(row('a'))).toBe('On hold');
  });
});
