import { describe, it, expect } from 'vitest';
import { mapCopilotAcpUpdate } from './acpMapping.js';

const u = (update: Record<string, unknown>) => ({ sessionId: 's', update });

describe('mapCopilotAcpUpdate', () => {
  it('maps message chunks and drops thoughts', () => {
    expect(mapCopilotAcpUpdate(u({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } })).events)
      .toEqual([{ type: 'message', payload: { chunk: 'hi', final: false } }]);
    expect(mapCopilotAcpUpdate(u({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'hm' } })).events)
      .toEqual([]);
  });
  it('maps usage_update and tool calls', () => {
    expect(mapCopilotAcpUpdate(u({ sessionUpdate: 'usage_update', used: 10, size: 100 })).usage).toEqual({ used: 10, size: 100 });
    const r = mapCopilotAcpUpdate(u({ sessionUpdate: 'tool_call', toolCallId: 'c1', title: 'run', kind: 'execute', rawInput: { command: 'ls' } }));
    expect(r.events[0]).toMatchObject({ type: 'tool_call', payload: { toolUseId: 'c1', input: { command: 'ls' } } });
  });
});
