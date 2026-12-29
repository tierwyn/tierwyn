import { describe, it, expect } from 'vitest';
import type { TranscriptEvent } from '@tierwyn/shared';
import { pickupWindow } from './pickup.js';

function msg(ts: number): TranscriptEvent {
  return {
    id: `m${ts}`, sessionId: 's', type: 'message',
    payload: { chunk: 'x', final: true }, sender: 'agent', seq: ts, ts,
  };
}
function done(ts: number): TranscriptEvent {
  return {
    id: `d${ts}`, sessionId: 's', type: 'status',
    payload: { status: 'done' }, sender: 'agent', seq: ts, ts,
  };
}
function approval(ts: number): TranscriptEvent {
  return {
    id: `a${ts}`, sessionId: 's', type: 'interaction_request',
    payload: { requestId: 'r', toolName: 'Bash' }, sender: 'agent', seq: ts, ts,
  };
}
function err(ts: number): TranscriptEvent {
  return {
    id: `e${ts}`, sessionId: 's', type: 'error',
    payload: { message: 'boom' }, sender: 'agent', seq: ts, ts,
  };
}

function tool(ts: number): TranscriptEvent {
  return {
    id: `t${ts}`, sessionId: 's', type: 'tool_call',
    payload: { name: 'Bash', input: {} }, sender: 'agent', seq: ts, ts,
  };
}

function promptEv(ts: number): TranscriptEvent {
  return {
    id: `p${ts}`, sessionId: 's', type: 'prompt',
    payload: { text: 'update docs' }, sender: 'user', seq: ts, ts,
  };
}

describe('pickupWindow', () => {
  it.each([
    ['nothing after the cursor',        [msg(1)],              { lastReportTs: 5, ifFresh: true }, null],
    ['only a status after the cursor',  [msg(1), done(6)],     { lastReportTs: 5, ifFresh: true }, null],
    ['already heard in the browser',    [msg(6), done(7)],     { lastReportTs: 5, heardTs: 6, ifFresh: true }, null],
    ['a new message',                   [msg(1), msg(6)],      { lastReportTs: 5, ifFresh: true }, [6]],
    ['an old unresolved approval',      [approval(1), msg(2)], { lastReportTs: 5, ifFresh: true }, [1, 2]],
    ['replay ignores the cursor',       [msg(1)],              { lastReportTs: 5, replay: true }, [1]],
    ['plain report, only a status',     [msg(1), done(6)],     { lastReportTs: 5 }, null],
    ['plain report, nothing at all',    [msg(1)],              { lastReportTs: 5 }, null],
    ['plain report, silent work',       [msg(1), tool(6), done(7)], { lastReportTs: 5 }, [6, 7]],
    ['plain report, prompt-only dropped', [msg(1), promptEv(6)], { lastReportTs: 5 }, null],
    ['first report of a call',          [msg(1)],              { lastReportTs: null }, [1]],
    ['an error after the cursor',       [msg(1), err(6)],      { lastReportTs: 5, ifFresh: true }, [6]],
  ])('%s', (_n, events, o, want) => {
    expect(pickupWindow(events, o)?.map((e) => e.ts) ?? null).toEqual(want);
  });
});
