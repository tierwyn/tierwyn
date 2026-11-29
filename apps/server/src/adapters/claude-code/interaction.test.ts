import { describe, it, expect, vi } from 'vitest';
import { ClaudeCodeAdapter } from './index.js';
import type { NormalisedEvent } from '@tierwyn/shared';

function capture(adapter: ClaudeCodeAdapter): NormalisedEvent[] {
  const events: NormalisedEvent[] = [];
  adapter.streamEvents().on('event', (e: NormalisedEvent) => events.push(e));
  return events;
}

async function started(): Promise<ClaudeCodeAdapter> {
  const a = new ClaudeCodeAdapter({ interactionMode: 'prompt' });
  await a.start({ sessionId: 's', conversationId: 'c', cwd: '/tmp', model: 'm' });
  return a;
}

describe('ClaudeCodeAdapter permission interaction', () => {
  it('emits interaction_request + status:waiting and resolves allow', async () => {
    const a = await started();
    const events = capture(a);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const promise = (a as any)._canUseTool('Bash', { command: 'ls' }, { suggestions: undefined });

    const req = events.find((e) => e.type === 'interaction_request');
    expect(req).toBeDefined();
    expect(req!.payload).toMatchObject({ kind: 'permission', toolName: 'Bash' });
    expect(events.some((e) => e.type === 'status' && e.payload.status === 'waiting')).toBe(true);

    const requestId = (req as Extract<NormalisedEvent, { type: 'interaction_request' }>).payload.requestId;
    a.respondToInteraction(requestId, { selection: ['allow'] });

    const result = await promise;
    expect(result).toMatchObject({ behavior: 'allow' });
    expect(events.some((e) => e.type === 'interaction_resolved')).toBe(true);
  });

  it('resolves deny with the operator reason', async () => {
    const a = await started();
    const events = capture(a);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const promise = (a as any)._canUseTool('Bash', { command: 'rm -rf /' }, {});
    const req = events.find((e) => e.type === 'interaction_request')!;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const requestId = (req as any).payload.requestId;
    a.respondToInteraction(requestId, { selection: ['deny'], text: 'too risky' });
    const result = await promise;
    expect(result).toMatchObject({ behavior: 'deny', message: 'too risky' });
  });

  it('auto-denies pending interactions on stop (hang-safety)', async () => {
    const a = await started();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const promise = (a as any)._canUseTool('Bash', { command: 'ls' }, {});
    await a.stop();
    const result = await promise;
    expect(result).toMatchObject({ behavior: 'deny' });
  });
});

describe('ClaudeCodeAdapter question interaction', () => {
  it('emits a question interaction_request via canUseTool', async () => {
    const a = await started();
    const events = capture(a);
    // canUseTool is the SDK permission callback that surfaces AskUserQuestion.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (a as any)._canUseTool('AskUserQuestion', { questions: [{ question: 'Pick a DB', header: 'DB',
      multiSelect: false, options: [{ label: 'Postgres' }, { label: 'SQLite' }] }] }, {});
    const req = events.find((e) => e.type === 'interaction_request');
    expect(req).toBeDefined();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((req as any).payload.kind).toBe('question');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((req as any).payload.choices.map((c: any) => c.label)).toEqual(['Postgres', 'SQLite']);
  });

  it('resolves canUseTool with the answer in updatedInput', async () => {
    const a = await started();
    const events = capture(a);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const promise = (a as any)._canUseTool('AskUserQuestion',
      { questions: [{ question: 'Pick', header: 'H', options: [{ label: 'A' }, { label: 'B' }] }] }, {});
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const requestId = (events.find((e) => e.type === 'interaction_request') as any).payload.requestId;
    a.respondToInteraction(requestId, { selection: ['B'] });
    const result = await promise;
    expect(result.behavior).toBe('allow');
    expect(result.updatedInput.answers).toMatchObject({ Pick: 'B' });
  });
});

const AUTO_FALLBACK_NOTICE =
  '\n[permissions] Auto mode is not available for this model; running in default (permission cards).\n';

function resultIterable() {
  return {
    async *[Symbol.asyncIterator]() {
      yield { type: 'result', is_error: false, result: 'ok', usage: { output_tokens: 4 } };
    },
  };
}

function permissionNotices(events: NormalisedEvent[]): string[] {
  return events
    .filter((e): e is Extract<NormalisedEvent, { type: 'message' }> => e.type === 'message')
    .map((e) => e.payload.chunk)
    .filter((chunk) => chunk.includes('[permissions]'));
}

async function startedWithQuery(interactionMode: 'bypass' | 'questions' | 'prompt' = 'bypass'): Promise<ClaudeCodeAdapter> {
  const adapter = new ClaudeCodeAdapter({
    interactionMode,
    queryFn: vi.fn(() => resultIterable()) as never,
  });
  await adapter.start({ sessionId: 's', conversationId: 'c-auto', cwd: '/tmp', model: 'm' });
  return adapter;
}

function liveQuery(
  adapter: ClaudeCodeAdapter,
  mockSet: ReturnType<typeof vi.fn>,
  attached: boolean,
): void {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (adapter as any)._query = { setPermissionMode: mockSet };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (adapter as any)._canUseToolAttached = attached;
}

describe('ClaudeCodeAdapter live setPermissionMode replaces the turn override', () => {
  it('after a plan override, setPermissionMode(prompt) calls SDK default', async () => {
    const adapter = await startedWithQuery('prompt');
    await adapter.sendPrompt('hi', [], undefined, undefined, { permissionMode: 'plan' });
    const mockSet = vi.fn().mockResolvedValue(undefined);
    liveQuery(adapter, mockSet, true);

    await adapter.setPermissionMode('prompt');
    expect(mockSet).toHaveBeenCalledWith('default');
  });

  it('after dontAsk on a prompt-started conversation, setPermissionMode(prompt) calls SDK default', async () => {
    const adapter = await startedWithQuery('prompt');
    await adapter.sendPrompt('hi', [], undefined, undefined, { permissionMode: 'dontAsk' });
    const mockSet = vi.fn().mockResolvedValue(undefined);
    liveQuery(adapter, mockSet, true);

    await adapter.setPermissionMode('prompt');
    expect(mockSet).toHaveBeenCalledWith('default');
  });

  it('rejects prompt when the live query was created in bypass without canUseTool', async () => {
    const adapter = await startedWithQuery('bypass');
    await adapter.sendPrompt('hi');
    const mockSet = vi.fn().mockResolvedValue(undefined);
    liveQuery(adapter, mockSet, false);

    await expect(adapter.setPermissionMode('prompt')).rejects.toThrow(/canUseTool is bound at query creation/);
    expect(mockSet).not.toHaveBeenCalled();
  });

  it('resolves prompt after a bypass conversation that attached canUseTool via a plan override', async () => {
    const adapter = await startedWithQuery('bypass');
    await adapter.sendPrompt('hi', [], undefined, undefined, { permissionMode: 'plan' });
    const mockSet = vi.fn().mockResolvedValue(undefined);
    liveQuery(adapter, mockSet, true);

    await adapter.setPermissionMode('prompt');
    expect(mockSet).toHaveBeenCalledWith('default');
  });

  it('with no override, prompt maps to default and bypass maps to bypassPermissions', async () => {
    const adapter = await startedWithQuery('prompt');
    await adapter.sendPrompt('hi');
    const mockSet = vi.fn().mockResolvedValue(undefined);
    liveQuery(adapter, mockSet, true);

    await adapter.setPermissionMode('prompt');
    expect(mockSet).toHaveBeenCalledWith('default');

    mockSet.mockClear();
    await adapter.setPermissionMode('bypass');
    expect(mockSet).toHaveBeenCalledWith('bypassPermissions');
  });

  it('restricted extraArg survives after dropping a plan override', async () => {
    const adapter = await startedWithQuery('prompt');
    await adapter.sendPrompt('hi', [], undefined, undefined, { restricted: true, permissionMode: 'plan' });
    const mockSet = vi.fn().mockResolvedValue(undefined);
    liveQuery(adapter, mockSet, true);

    await adapter.setPermissionMode('bypass');
    expect(mockSet).toHaveBeenCalledWith('acceptEdits');
  });
});

describe('ClaudeCodeAdapter auto permissionMode fallback notice', () => {
  it('status permissionMode fallback emits one notice', async () => {
    const adapter = await startedWithQuery('prompt');
    await adapter.sendPrompt('hi', [], undefined, undefined, { permissionMode: 'auto' });
    const events = capture(adapter);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (adapter as any)._handleSdkMessage({ type: 'system', subtype: 'status', permissionMode: 'default' });
    expect(permissionNotices(events)).toEqual([AUTO_FALLBACK_NOTICE]);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (adapter as any)._handleSdkMessage({ type: 'system', subtype: 'status', permissionMode: 'default' });
    expect(permissionNotices(events)).toEqual([AUTO_FALLBACK_NOTICE]);
  });

  it('live setPermissionMode drops an auto override and calls SDK default without a fallback notice', async () => {
    const adapter = await startedWithQuery('prompt');
    await adapter.sendPrompt('hi', [], undefined, undefined, { permissionMode: 'auto' });
    const mockSet = vi.fn().mockResolvedValue({ mode: 'default' });
    liveQuery(adapter, mockSet, true);
    const events = capture(adapter);

    await adapter.setPermissionMode('prompt');
    expect(mockSet).toHaveBeenCalledWith('default');
    expect(permissionNotices(events)).toEqual([]);
  });
});
