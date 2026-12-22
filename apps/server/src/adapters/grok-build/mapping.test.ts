import { describe, it, expect } from 'vitest';
import { mapAcpUpdate, type HeldToolCalls } from './mapping.js';

describe('mapAcpUpdate', () => {
  it('maps agent_message_chunk → message event', () => {
    const out = mapAcpUpdate({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'hello' },
    });
    expect(out).toEqual([{ type: 'message', payload: { chunk: 'hello', final: false } }]);
  });

  it('maps agent_thought_chunk → message event (renders as prose)', () => {
    const out = mapAcpUpdate({
      sessionUpdate: 'agent_thought_chunk',
      content: { type: 'text', text: 'thinking...' },
    });
    expect(out).toHaveLength(1);
    expect(out[0].type).toBe('message');
    expect((out[0].payload as { chunk: string }).chunk).toBe('thinking...');
  });

  it('drops empty message chunks (no card)', () => {
    const out = mapAcpUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '' } });
    expect(out).toEqual([]);
  });

  it('maps tool_call with edit kind → tool_call + file_change', () => {
    const out = mapAcpUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 'tc1',
      title: 'edit',
      kind: 'edit',
      rawInput: { file_path: '/repo/a.ts' },
      locations: [{ path: '/repo/a.ts' }],
    });
    expect(out).toEqual([
      { type: 'tool_call', payload: { toolUseId: 'tc1', name: 'edit', input: { file_path: '/repo/a.ts' } } },
      { type: 'file_change', payload: { path: '/repo/a.ts', kind: 'modified', toolUseId: 'tc1' } },
    ]);
  });

  it('maps tool_call create → created kind', () => {
    const out = mapAcpUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 'tc2',
      title: 'write',
      kind: 'create',
      locations: [{ path: '/repo/new.ts' }],
    });
    expect(out.find((e) => e.type === 'file_change')).toEqual({
      type: 'file_change',
      payload: { path: '/repo/new.ts', kind: 'created', toolUseId: 'tc2' },
    });
  });

  it('maps harness search_replace (no ACP kind/locations) → file_change modified', () => {
    const out = mapAcpUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-sr',
      title: 'search_replace',
      rawInput: {
        file_path: '/repo/a.ts',
        old_string: 'foo',
        new_string: 'bar',
      },
    });
    expect(out).toEqual([
      {
        type: 'tool_call',
        payload: {
          toolUseId: 'tc-sr',
          name: 'search_replace',
          input: { file_path: '/repo/a.ts', old_string: 'foo', new_string: 'bar' },
        },
      },
      { type: 'file_change', payload: { path: '/repo/a.ts', kind: 'modified', toolUseId: 'tc-sr' } },
    ]);
  });

  it('maps harness write (no ACP kind/locations) → file_change created', () => {
    const out = mapAcpUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-w',
      title: 'write',
      rawInput: { file_path: '/repo/new.ts', content: 'hello\n' },
    });
    expect(out.find((e) => e.type === 'file_change')).toEqual({
      type: 'file_change',
      payload: { path: '/repo/new.ts', kind: 'created', toolUseId: 'tc-w' },
    });
  });

  it('does not emit file_change for read_file', () => {
    const out = mapAcpUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-r',
      title: 'read_file',
      rawInput: { target_file: '/repo/a.ts' },
    });
    expect(out.every((e) => e.type !== 'file_change')).toBe(true);
  });

  it('injects subagent_type on spawn_subagent so the web heuristic groups it', () => {
    const omitted = mapAcpUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 'spawn-1',
      title: 'spawn_subagent',
      rawInput: { description: 'explore repo', prompt: 'list files', background: true },
    });
    expect(omitted[0]).toEqual({
      type: 'tool_call',
      payload: {
        toolUseId: 'spawn-1',
        name: 'spawn_subagent',
        input: {
          description: 'explore repo',
          prompt: 'list files',
          background: true,
          subagent_type: 'general-purpose',
        },
      },
    });

    const explicit = mapAcpUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 'spawn-2',
      title: 'spawn_subagent',
      rawInput: { description: 'look around', subagent_type: 'explore' },
    });
    expect((explicit[0] as { payload: { input: Record<string, unknown> } }).payload.input.subagent_type).toBe('explore');
  });

  it('maps tool_call_update completed → tool_result', () => {
    const out = mapAcpUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc1',
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: 'ok' } }],
    });
    expect(out).toEqual([{ type: 'tool_result', payload: { toolUseId: 'tc1', content: 'ok', isError: false } }]);
  });

  it('maps tool_call_update failed → tool_result isError', () => {
    const out = mapAcpUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc1',
      status: 'failed',
      content: 'boom',
    });
    expect(out).toEqual([{ type: 'tool_result', payload: { toolUseId: 'tc1', content: 'boom', isError: true } }]);
  });

  it('ignores non-completed tool_call_update (in-flight progress)', () => {
    const out = mapAcpUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc1',
      status: 'in_progress',
      content: 'partial',
    });
    expect(out).toEqual([]);
  });

  it('ignores out-of-band variants (cost, available_commands_update, user_message_chunk)', () => {
    for (const variant of ['cost', 'available_commands_update', 'user_message_chunk', 'model_changed']) {
      expect(mapAcpUpdate({ sessionUpdate: variant })).toEqual([]);
    }
  });

  it('ignores unknown variants', () => {
    expect(mapAcpUpdate({ sessionUpdate: 'something_new' })).toEqual([]);
  });
});

// Frames captured from `agent acp` 2026.12.15: calls are announced with empty
// args, args stream in status-less updates, output arrives in rawOutput, and
// the CLI never sends status 'failed'.
describe('mapAcpUpdate: agent acp deferred args', () => {
  const run = (title: string, kind: string, args: Record<string, unknown>[], done: Record<string, unknown>) => {
    const held: HeldToolCalls = new Map();
    const frames: Record<string, unknown>[] = [
      { sessionUpdate: 'tool_call', title, kind, status: 'pending', rawInput: {} },
      ...args.map((rawInput) => ({ sessionUpdate: 'tool_call_update', title: `${title} …`, rawInput })),
      { sessionUpdate: 'tool_call_update', status: 'in_progress' },
      { sessionUpdate: 'tool_call_update', status: 'completed', ...done },
    ];
    const out = frames.map((f) => mapAcpUpdate({ toolCallId: 'c1', ...f }, held));
    expect(held.size).toBe(0);
    return out;
  };

  it('emits one tool_call with the final args once the call starts, then the output', () => {
    const out = run('Terminal', 'execute', [{ command: 'npm' }, { command: 'npm test' }], {
      rawOutput: { exitCode: 0, stdout: 'ok\n', stderr: '' },
    });
    expect(out.slice(0, 3).flat()).toEqual([]); // partial args are never recorded
    expect(out[3]).toEqual([{ type: 'tool_call', payload: { toolUseId: 'c1', name: 'Terminal', input: { command: 'npm test' } } }]);
    expect(out[4]).toEqual([{ type: 'tool_result', payload: { toolUseId: 'c1', content: 'ok\n', isError: false } }]);
  });

  it('marks non-zero exits and reported errors as errors', () => {
    expect(run('Terminal', 'execute', [{ command: 'x' }], { rawOutput: { exitCode: 3, stdout: 'out\n', stderr: 'err\n' } }).flat().at(-1))
      .toEqual({ type: 'tool_result', payload: { toolUseId: 'c1', content: 'out\nerr\n(exit code 3)', isError: true } });
    expect(run('grep', 'search', [{ pattern: '(' }], { rawOutput: { error: 'bad regex' } }).flat().at(-1))
      .toEqual({ type: 'tool_result', payload: { toolUseId: 'c1', content: 'bad regex', isError: true } });
  });

  it('records read text and search summaries', () => {
    expect(run('Read File', 'read', [{ path: '/a' }], { rawOutput: { content: 'alpha\n' } }).flat().at(-1))
      .toMatchObject({ payload: { content: 'alpha\n', isError: false } });
    expect(run('grep', 'search', [{ pattern: 'b' }], { rawOutput: { totalMatches: 1, truncated: false } }).flat().at(-1))
      .toMatchObject({ payload: { content: '{"totalMatches":1,"truncated":false}', isError: false } });
  });

  it('records an edit as file_change with a trimmed diff, not the whole file as the result', () => {
    const lines = Array.from({ length: 50 }, (_, i) => `l${i}`);
    const out = run('Edit File', 'edit', [{ path: '/r/a.ts' }], {
      content: [{ type: 'diff', path: '/r/a.ts', oldText: lines.join('\n'), newText: lines.map((l) => (l === 'l25' ? 'NEW' : l)).join('\n') }],
    });
    expect(out[2]).toHaveLength(1); // file_change waits for the edit to succeed
    expect(out[3]).toEqual([
      { type: 'tool_result', payload: { toolUseId: 'c1', content: '', isError: false } },
      {
        type: 'file_change',
        payload: {
          path: '/r/a.ts', kind: 'modified', toolUseId: 'c1',
          diff: '--- a//r/a.ts\n+++ b//r/a.ts\n@@ -23,7 +23,7 @@\n l22\n l23\n l24\n-l25\n+NEW\n l26\n l27\n l28',
        },
      },
    ]);
  });

  it('detects created and deleted files', () => {
    const change = (title: string, kind: string, oldText: unknown, newText: string) =>
      run(title, kind, [{ path: '/r/b' }], { content: [{ type: 'diff', path: '/r/b', oldText, newText }] }).flat().at(-1);
    // The CLI mis-parses its own `--- /dev/null` / `+++ b/…` headers into the texts.
    expect(change('Edit File', 'edit', '-- /dev/null', '++ b//r/b\nnew')).toMatchObject({
      payload: { kind: 'created', diff: '--- a//r/b\n+++ b//r/b\n@@ -0,0 +1,1 @@\n+new' },
    });
    expect(change('Edit File', 'edit', null, 'new')).toMatchObject({ payload: { kind: 'created' } });
    expect(change('Edit File', 'edit', 'old', '')).toMatchObject({ payload: { kind: 'modified' } });
    expect(change('Delete File', 'delete', '/r/b', '')).toMatchObject({ payload: { kind: 'deleted' } });
  });

  it('flags an edit that completes without a diff as failed', () => {
    const out = run('Edit File', 'edit', [{ path: '/r/a.ts' }], {}).flat();
    expect(out.map((e) => e.type)).toEqual(['tool_call', 'tool_result']);
    expect(out[1]).toMatchObject({ payload: { isError: true } });
  });

  it('exposes Task calls to the web helper grouping', () => {
    const out = run('Task: Subagent task', 'other', [{ _toolName: 'task', description: 'd', subagentType: 'explore' }], {}).flat();
    expect(out[0]).toMatchObject({ payload: { input: { subagent_type: 'explore' } } });
  });
});
