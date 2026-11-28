import { describe, it, expect } from 'vitest';
import type { HelperEvent } from '@tierwyn/shared';
import { mapOpenCodeAcpUpdate, OpenCodeChildSessionTracker } from './acpMapping.js';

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

describe('OpenCodeChildSessionTracker', () => {
  it('emits running and completed helper snapshots from _meta["opencode/child-session"] and preserves startedAt', () => {
    let clock = 1_000;
    const emitted: Array<{ type: 'helper'; payload: HelperEvent['payload'] }> = [];
    const tracker = new OpenCodeChildSessionTracker({
      emit: (ev) => emitted.push(ev),
      now: () => clock,
    });

    // Official OpenCode ACP shape: update._meta["opencode/child-session"] with id/parentID/depth/title
    const started = tracker.observe({
      sessionId: 'ses_parent',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'ses_child_1:call_1',
        title: 'Explore the codebase: src/app.ts',
        _meta: {
          'opencode/child-session': {
            id: 'ses_child_1',
            parentID: 'ses_parent',
            depth: 1,
            title: 'Explore the codebase',
            toolCallId: 'tc_launch_1',
          },
        },
      },
    });
    expect(started).toBe(true);
    expect(emitted).toEqual([
      {
        type: 'helper',
        payload: {
          taskId: 'ses_child_1',
          label: 'Explore the codebase',
          description: '',
          status: 'running',
          startedAt: 1_000,
          toolUseId: 'tc_launch_1',
          parentTaskId: 'ses_parent',
        },
      },
    ]);

    // Unchanged repeat frame on the same child session should not flood duplicate helper events
    clock = 2_000;
    const duplicate = tracker.observe({
      sessionId: 'ses_parent',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'working...' },
        _meta: {
          'opencode/child-session': {
            id: 'ses_child_1',
            parentID: 'ses_parent',
            depth: 1,
            title: 'Explore the codebase',
            toolCallId: 'tc_launch_1',
          },
        },
      },
    });
    expect(duplicate).toBe(false);
    expect(emitted).toHaveLength(1);

    // Completion update (also supporting params._meta and sessionId/parentSessionId aliases)
    clock = 5_500;
    const finished = tracker.observe({
      sessionId: 'ses_parent',
      _meta: {
        'opencode/child-session': {
          sessionId: 'ses_child_1',
          status: 'completed',
          summary: 'Found 3 matching files',
        },
      },
      update: {
        sessionUpdate: 'session_info_update',
      },
    });
    expect(finished).toBe(true);
    expect(emitted).toHaveLength(2);
    expect(emitted[1]).toEqual({
      type: 'helper',
      payload: {
        taskId: 'ses_child_1',
        label: 'Explore the codebase',
        description: '',
        status: 'completed',
        startedAt: 1_000,
        toolUseId: 'tc_launch_1',
        parentTaskId: 'ses_parent',
        summary: 'Found 3 matching files',
      },
    });
  });

  it('skips emit when AcpSubagentTracker already tracks the same taskId', () => {
    const emitted: Array<{ type: 'helper'; payload: HelperEvent['payload'] }> = [];
    const tracker = new OpenCodeChildSessionTracker({
      emit: (ev) => emitted.push(ev),
      now: () => 2_000,
    });

    const handled = tracker.observe(
      {
        sessionId: 'ses_parent',
        update: {
          sessionUpdate: 'tool_call',
          _meta: {
            'opencode/child-session': {
              id: 'ses_owned_by_subagents',
              parentID: 'ses_parent',
              title: 'Explorer',
              status: 'running',
            },
          },
        },
      },
      (id) => id === 'ses_owned_by_subagents',
    );

    expect(handled).toBe(false);
    expect(emitted).toHaveLength(0);
  });

  it('close marks still-running child helpers stopped and skips already-completed helpers', () => {
    const emitted: Array<{ type: 'helper'; payload: HelperEvent['payload'] }> = [];
    const tracker = new OpenCodeChildSessionTracker({
      emit: (ev) => emitted.push(ev),
      now: () => 3_000,
    });

    tracker.observe({
      sessionId: 'ses_parent',
      update: {
        sessionUpdate: 'tool_call',
        _meta: {
          'opencode/child-session': {
            id: 'ses_running',
            agent: 'researcher',
            description: 'Inspect logs',
            status: 'running',
          },
        },
      },
    });
    tracker.observe({
      sessionId: 'ses_parent',
      update: {
        sessionUpdate: 'session_info_update',
        _meta: {
          'opencode/child-session': {
            id: 'ses_done',
            name: 'formatter',
            status: 'done',
          },
        },
      },
    });

    emitted.length = 0;
    tracker.close();

    expect(emitted).toEqual([
      {
        type: 'helper',
        payload: {
          taskId: 'ses_running',
          label: 'researcher',
          description: 'Inspect logs',
          status: 'stopped',
          startedAt: 3_000,
        },
      },
    ]);
  });

  it('ignores frames without _meta["opencode/child-session"] or without an id', () => {
    const emitted: Array<{ type: 'helper'; payload: HelperEvent['payload'] }> = [];
    const tracker = new OpenCodeChildSessionTracker({ emit: (ev) => emitted.push(ev) });

    expect(tracker.observe({ sessionId: 'ses_1', update: { sessionUpdate: 'agent_message_chunk' } })).toBe(false);
    expect(
      tracker.observe({
        sessionId: 'ses_1',
        update: { sessionUpdate: 'tool_call', _meta: { 'opencode/child-session': { title: 'no id' } } },
      }),
    ).toBe(false);
    expect(emitted).toHaveLength(0);
  });
});
