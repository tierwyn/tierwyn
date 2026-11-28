import { describe, it, expect } from 'vitest';
import { mapOpenCodeAcpUpdate } from './acpMapping.js';

describe('mapOpenCodeAcpUpdate', () => {
  it('maps agent_message_chunk to a message event', () => {
    const out = mapOpenCodeAcpUpdate({
      sessionId: 'ses_1',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'hello' },
      },
    });
    expect(out.events).toEqual([{ type: 'message', payload: { chunk: 'hello', final: false } }]);
    expect(out.usage).toBeUndefined();
  });

  it('maps agent_thought_chunk to a message event', () => {
    const out = mapOpenCodeAcpUpdate({
      sessionId: 'ses_1',
      update: {
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: 'thinking...' },
      },
    });
    expect(out.events).toEqual([{ type: 'message', payload: { chunk: 'thinking...', final: false } }]);
    expect(out.usage).toBeUndefined();
  });

  it('maps tool_call with rawInput and write locations to tool_call + file_change', () => {
    const out = mapOpenCodeAcpUpdate({
      sessionId: 'ses_1',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'call_1',
        title: 'edit',
        kind: 'edit',
        rawInput: { filePath: '/tmp/a.ts' },
        locations: [{ path: '/tmp/a.ts' }],
      },
    });
    expect(out.events).toEqual([
      { type: 'tool_call', payload: { toolUseId: 'call_1', name: 'edit', input: { filePath: '/tmp/a.ts' } } },
      { type: 'file_change', payload: { path: '/tmp/a.ts', kind: 'modified', toolUseId: 'call_1' } },
    ]);
  });

  it('maps tool_call_update completed and failed to tool_result', () => {
    const ok = mapOpenCodeAcpUpdate({
      sessionId: 'ses_1',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call_1',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'ok output' } }],
      },
    });
    expect(ok.events).toEqual([
      { type: 'tool_result', payload: { toolUseId: 'call_1', content: 'ok output', isError: false } },
    ]);

    const fail = mapOpenCodeAcpUpdate({
      sessionId: 'ses_1',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call_2',
        status: 'failed',
        content: [{ type: 'text', text: 'boom' }],
      },
    });
    expect(fail.events).toEqual([
      { type: 'tool_result', payload: { toolUseId: 'call_2', content: 'boom', isError: true } },
    ]);
  });

  it('maps usage_update { used, size, cost } to usage without emitting events', () => {
    const out = mapOpenCodeAcpUpdate({
      sessionId: 'ses_1',
      update: {
        sessionUpdate: 'usage_update',
        used: 16049,
        size: 200000,
        cost: { amount: 0.012, currency: 'USD' },
      },
    });
    expect(out.events).toEqual([]);
    expect(out.usage).toEqual({ used: 16049, size: 200000, costUsd: 0.012 });
  });

  it('also accepts numeric cost in usage_update', () => {
    const out = mapOpenCodeAcpUpdate({
      sessionId: 'ses_1',
      update: {
        sessionUpdate: 'usage_update',
        used: 5000,
        size: 100000,
        cost: 0.005,
      },
    });
    expect(out.events).toEqual([]);
    expect(out.usage).toEqual({ used: 5000, size: 100000, costUsd: 0.005 });
  });
});
