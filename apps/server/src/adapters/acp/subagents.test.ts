import { describe, it, expect, vi } from 'vitest';
import type { HelperEvent } from '@tierwyn/shared';
import { ACP_CLIENT_CAPABILITIES, AcpSubagentTracker } from './subagents.js';

describe('ACP_CLIENT_CAPABILITIES', () => {
  it('advertises subagents alongside fs and terminal disabled', () => {
    expect(ACP_CLIENT_CAPABILITIES).toEqual({
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false,
      subagents: {},
    });
  });
});

describe('AcpSubagentTracker', () => {
  it('observe ignores non-subagent_update frames and returns false', () => {
    const emitted: Array<{ type: 'helper'; payload: HelperEvent['payload'] }> = [];
    const tracker = new AcpSubagentTracker({ emit: (ev) => emitted.push(ev) });

    expect(tracker.observe({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } })).toBe(false);
    expect(tracker.observe({ sessionUpdate: 'tool_call', toolCallId: 'tc1' })).toBe(false);
    expect(tracker.observe({ sessionUpdate: 'subagent_update' })).toBe(false);
    expect(emitted).toHaveLength(0);
  });

  it('observe emits running helper snapshot and preserves startedAt on completion', () => {
    let clock = 1_000;
    const emitted: Array<{ type: 'helper'; payload: HelperEvent['payload'] }> = [];
    const tracker = new AcpSubagentTracker({
      emit: (ev) => emitted.push(ev),
      now: () => clock,
    });

    const handledStart = tracker.observe({
      sessionUpdate: 'subagent_update',
      sessionId: 'child-1',
      title: 'Explore',
      description: 'Search codebase',
      status: 'pending',
      toolCallId: 'tc-42',
      parentSessionId: 'parent-0',
      capabilities: { cancel: true },
    });
    expect(handledStart).toBe(true);
    expect(tracker.has('child-1')).toBe(true);
    expect(tracker.canCancel('child-1')).toBe(true);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toEqual({
      type: 'helper',
      payload: {
        taskId: 'child-1',
        label: 'Explore',
        description: 'Search codebase',
        status: 'running',
        startedAt: 1_000,
        toolUseId: 'tc-42',
        parentTaskId: 'parent-0',
      },
    });

    clock = 5_500;
    const handledDone = tracker.observe({
      sessionUpdate: 'subagent_update',
      sessionId: 'child-1',
      status: 'completed',
      summary: 'Found 3 files',
    });
    expect(handledDone).toBe(true);
    expect(emitted).toHaveLength(2);
    expect(emitted[1]).toEqual({
      type: 'helper',
      payload: {
        taskId: 'child-1',
        label: 'Explore',
        description: 'Search codebase',
        status: 'completed',
        startedAt: 1_000,
        toolUseId: 'tc-42',
        parentTaskId: 'parent-0',
        summary: 'Found 3 files',
      },
    });
  });

  it('cancel sends child sessionId when capabilities.cancel is true', () => {
    const tracker = new AcpSubagentTracker({ emit: () => {} });
    tracker.observe({
      sessionUpdate: 'subagent_update',
      subagentId: 'sub-99',
      name: 'Researcher',
      status: 'running',
      capabilities: { cancel: true },
    });

    const sendCancel = vi.fn();
    tracker.cancel('sub-99', sendCancel);
    expect(sendCancel).toHaveBeenCalledTimes(1);
    expect(sendCancel).toHaveBeenCalledWith('sub-99');
  });

  it('cancel accepts object-form capabilities.cancel', () => {
    const tracker = new AcpSubagentTracker({ emit: () => {} });
    tracker.observe({
      sessionUpdate: 'subagent_update',
      subagentId: 'sub-obj',
      name: 'Researcher',
      status: 'running',
      capabilities: { cancel: {} },
    });

    expect(tracker.canCancel('sub-obj')).toBe(true);
    const sendCancel = vi.fn();
    tracker.cancel('sub-obj', sendCancel);
    expect(sendCancel).toHaveBeenCalledTimes(1);
    expect(sendCancel).toHaveBeenCalledWith('sub-obj');
  });

  it('cancel throws helper_not_cancellable when capabilities.cancel is absent or false', () => {
    const tracker = new AcpSubagentTracker({ emit: () => {} });
    tracker.observe({
      sessionUpdate: 'subagent_update',
      sessionId: 'no-cap',
      status: 'running',
    });
    tracker.observe({
      sessionUpdate: 'subagent_update',
      sessionId: 'cap-false',
      status: 'running',
      capabilities: { cancel: false },
    });

    const sendCancel = vi.fn();
    expect(() => tracker.cancel('no-cap', sendCancel)).toThrow('helper_not_cancellable');
    expect(() => tracker.cancel('cap-false', sendCancel)).toThrow('helper_not_cancellable');
    expect(() => tracker.cancel('unknown-id', sendCancel)).toThrow('helper_not_cancellable');
    expect(sendCancel).not.toHaveBeenCalled();
  });

  it('cancel throws helper_not_cancellable after helper completes', () => {
    const tracker = new AcpSubagentTracker({ emit: () => {} });
    tracker.observe({
      sessionUpdate: 'subagent_update',
      sessionId: 'child-done',
      status: 'started',
      capabilities: { cancel: true },
    });
    expect(tracker.canCancel('child-done')).toBe(true);

    tracker.observe({
      sessionUpdate: 'subagent_update',
      sessionId: 'child-done',
      status: 'done',
    });
    expect(tracker.canCancel('child-done')).toBe(false);

    const sendCancel = vi.fn();
    expect(() => tracker.cancel('child-done', sendCancel)).toThrow('helper_not_cancellable');
    expect(sendCancel).not.toHaveBeenCalled();
  });

  it('close marks running helpers stopped and skips already-completed helpers', () => {
    const emitted: Array<{ type: 'helper'; payload: HelperEvent['payload'] }> = [];
    const tracker = new AcpSubagentTracker({
      emit: (ev) => emitted.push(ev),
      now: () => 2_000,
    });

    tracker.observe({
      sessionUpdate: 'subagent_update',
      sessionId: 'h-run',
      agent: 'planner',
      prompt: 'Plan the feature',
      status: 'running',
      capabilities: { cancel: true },
    });
    tracker.observe({
      sessionUpdate: 'subagent_update',
      sessionId: 'h-done',
      title: 'verifier',
      status: 'completed',
    });

    emitted.length = 0;
    tracker.close();

    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toEqual({
      type: 'helper',
      payload: {
        taskId: 'h-run',
        label: 'planner',
        description: 'Plan the feature',
        status: 'stopped',
        startedAt: 2_000,
      },
    });
    expect(tracker.canCancel('h-run')).toBe(false);
  });
});
