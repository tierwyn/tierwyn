import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { isCallRunning } from './callRunning.js';
import { IDLE_TURN_WATCH, stepTurnWatch, type TurnEdge, type TurnWatchInput } from './turnWatch.js';

const run = (inputs: TurnWatchInput[]): Array<TurnEdge | null> => {
  let watch = IDLE_TURN_WATCH;
  return inputs.map((i) => {
    const r = stepTurnWatch(watch, i);
    watch = r.watch;
    return r.edge;
  });
};
/** ws.ts drops running/waiting entries on close, so the map alone looks like "turn ended". */
const running = (statuses: Record<string, 'running' | 'waiting'>) => isCallRunning({
  callConversationId: 'c1', conversationId: 'c1', agentStatus: 'idle', conversationStatuses: statuses,
});

describe('stepTurnWatch', () => {
  it('reports a normal turn end once', () => {
    expect(run([
      { running: true, synced: true }, { running: false, synced: true }, { running: false, synced: true },
    ])).toEqual(['start', 'end', null]);
  });
  it('does not report when the socket drops mid-turn and the agent is still running after resync', () => {
    expect(run([
      { running: running({ c1: 'running' }), synced: true },
      { running: running({}), synced: false },
      { running: running({}), synced: false },
      { running: running({ c1: 'running' }), synced: false },
      { running: running({ c1: 'running' }), synced: true },
      { running: running({}), synced: true },
    ])).toEqual(['start', null, null, null, null, 'end']);
  });
  it('reports after resync when the turn really ended during the drop', () => {
    expect(run([
      { running: true, synced: true }, { running: false, synced: false }, { running: false, synced: true },
      { running: false, synced: true },
    ])).toEqual(['start', null, 'end-after-gap', null]);
  });
  it('ignores the running→done replay the server sends for a parked session on resubscribe', () => {
    expect(run([
      { running: false, synced: false }, { running: true, synced: false },
      { running: false, synced: false }, { running: false, synced: true },
    ])).toEqual([null, null, null, null]);
  });
});

describe('statusesSynced wiring', () => {
  const read = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8');
  it('ws.ts unsyncs on close, before clearing statuses, and syncs behind a ping barrier', () => {
    const ws = read('../ws.ts');
    const close = ws.slice(ws.indexOf('ws.onclose ='), ws.indexOf('ws.onerror ='));
    expect(close.indexOf('setStatusesSynced(false)')).toBeGreaterThan(-1);
    expect(close.indexOf('setStatusesSynced(false)')).toBeLessThan(close.indexOf('setConversationStatuses('));
    const open = ws.slice(ws.indexOf('ws.onopen ='), ws.indexOf('ws.onmessage ='));
    expect(open.indexOf("type: 'subscribe'")).toBeLessThan(open.indexOf('pingOnce('));
    expect(open).toContain('setStatusesSynced(true)');
  });
  it('App passes the flag to the call hook, which feeds it to the watch', () => {
    expect(read('../App.tsx')).toMatch(/useVoiceCall\(\{[^}]*statusesSynced,/);
    expect(read('../useVoiceCall.ts')).toContain('stepTurnWatch(turnWatchRef.current, { running: callRunning, synced: opts.statusesSynced');
  });
});
