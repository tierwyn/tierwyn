import { describe, it, expect } from 'vitest';
import { mapAgyAcpUpdate } from './acpMapping.js';

describe('mapAgyAcpUpdate', () => {
  it('maps agent_message_chunk text content to message event', () => {
    const res = mapAgyAcpUpdate({
      sessionId: '7926ff17-d7d8-44dc-bf27-f2991a3e5163',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Soft waves kiss the sand.' },
      },
    });
    expect(res.events).toEqual([
      { type: 'message', payload: { chunk: 'Soft waves kiss the sand.', final: false } },
    ]);
    expect(res.usage).toBeUndefined();
  });

  it('maps agent_thought_chunk text content to thinking message event', () => {
    const res = mapAgyAcpUpdate({
      sessionId: '7926ff17-d7d8-44dc-bf27-f2991a3e5163',
      update: {
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: 'Checking syllable count...' },
      },
    });
    expect(res.events).toEqual([
      { type: 'message', payload: { chunk: 'Checking syllable count...', final: false } },
    ]);
  });

  it('maps tool_call with locations and diff content to tool_call and file_change', () => {
    const res = mapAgyAcpUpdate({
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-1',
        title: 'edit_file',
        kind: 'edit',
        rawInput: { path: 'src/a.ts' },
        locations: [{ path: 'src/a.ts' }],
        content: [{ type: 'diff', path: 'src/b.ts', oldText: '', newText: 'export const x = 1;' }],
      },
    });
    expect(res.events).toEqual([
      { type: 'tool_call', payload: { toolUseId: 'tc-1', name: 'edit_file', input: { path: 'src/a.ts' } } },
      { type: 'file_change', payload: { path: 'src/a.ts', kind: 'modified', toolUseId: 'tc-1' } },
      { type: 'file_change', payload: { path: 'src/b.ts', kind: 'created', toolUseId: 'tc-1' } },
    ]);
  });

  it('maps tool_call_update in_progress, completed, and failed', () => {
    const inProg = mapAgyAcpUpdate({
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-2',
        status: 'in_progress',
        title: 'run_command',
        rawInput: { command: 'ls' },
      },
    });
    expect(inProg.events).toEqual([
      { type: 'tool_call', payload: { toolUseId: 'tc-2', name: 'run_command', input: { command: 'ls' } } },
    ]);

    const done = mapAgyAcpUpdate({
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-2',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'file1.ts\n' } }],
      },
    });
    expect(done.events).toEqual([
      { type: 'tool_result', payload: { toolUseId: 'tc-2', content: 'file1.ts\n', isError: false } },
    ]);

    const failed = mapAgyAcpUpdate({
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-2',
        status: 'failed',
        content: 'exit code 1',
      },
    });
    expect(failed.events).toEqual([
      { type: 'tool_result', payload: { toolUseId: 'tc-2', content: 'exit code 1', isError: true } },
    ]);
  });

  it('maps usage_update { used, size } and optional token counts', () => {
    const res = mapAgyAcpUpdate({
      sessionId: '7926ff17-d7d8-44dc-bf27-f2991a3e5163',
      update: {
        sessionUpdate: 'usage_update',
        used: 23210,
        size: 1048576,
      },
    });
    expect(res.events).toEqual([]);
    expect(res.usage).toEqual({ used: 23210, size: 1048576 });

    const withTokens = mapAgyAcpUpdate({
      update: {
        sessionUpdate: 'usage_update',
        used: 40000,
        size: 1048576,
        inputTokens: 25343,
        outputTokens: 1670,
        cachedReadTokens: 20062,
      },
    });
    expect(withTokens.usage).toEqual({
      used: 40000,
      size: 1048576,
      inputTokens: 25343,
      outputTokens: 1670,
      cacheReadTokens: 20062,
    });
  });

  it('ignores unknown sessionUpdate variants', () => {
    const res = mapAgyAcpUpdate({
      update: { sessionUpdate: 'session_info_update', title: 'Ocean Haiku' },
    });
    expect(res).toEqual({ events: [] });
  });
});
