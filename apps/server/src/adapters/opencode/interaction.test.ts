import { describe, it, expect } from 'vitest';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import type { NormalisedEvent } from '@tierwyn/shared';
import { detectPermissionBlock, OpenCodeAdapter } from './index.js';

function fakeAcpChild() {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const written: Record<string, unknown>[] = [];
  let buf = '';
  stdin.on('data', (chunk: Buffer) => {
    buf += chunk.toString();
    const lines = buf.split('\n');
    buf = lines.pop() ?? '';
    for (const line of lines) {
      if (!line.trim()) continue;
      const msg = JSON.parse(line) as Record<string, unknown>;
      written.push(msg);
      if (msg.method === 'initialize') {
        stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { protocolVersion: 1, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true, sse: true } } },
        }) + '\n');
      } else if (msg.method === 'session/new') {
        stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { sessionId: 'ses_perm_1' },
        }) + '\n');
      } else if (msg.method === 'session/set_model') {
        stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\n');
      }
    }
  });
  const proc = new EventEmitter() as EventEmitter & {
    stdin: PassThrough;
    stdout: PassThrough;
    stderr: PassThrough;
    kill: () => void;
    written: Record<string, unknown>[];
  };
  proc.stdin = stdin;
  proc.stdout = stdout;
  proc.stderr = stderr;
  proc.kill = () => {};
  proc.written = written;
  return proc;
}

describe('opencode permission-block detection', () => {
  it('flags a permission-denied result line', () => {
    const msg = detectPermissionBlock('Error: tool "bash" requires approval (permission denied)');
    expect(msg).toContain('needed approval');
  });
  it('returns null for normal output', () => {
    expect(detectPermissionBlock('Done. Edited 2 files.')).toBeNull();
  });
  it('flags awaiting approval', () => {
    expect(detectPermissionBlock('tool awaiting approval from user')).toContain('needed approval');
  });
  it('does not flag structured JSON frames containing approval or permission phrases', () => {
    const jsonMessage = JSON.stringify({
      type: 'text',
      part: { type: 'text', text: 'There is 1 proposed feature awaiting approval' },
    });
    expect(detectPermissionBlock(jsonMessage)).toBeNull();

    const jsonToolResult = JSON.stringify({
      type: 'tool_result',
      part: { type: 'tool', output: 'permission denied' },
    });
    expect(detectPermissionBlock(jsonToolResult)).toBeNull();
  });
});

describe('OpenCodeAdapter ACP permission interactions', () => {
  it('auto-allows permission request via pickAcpAutoAllow in bypass mode', async () => {
    const child = fakeAcpChild();
    const adapter = new OpenCodeAdapter({
      interactionMode: 'bypass',
      spawn: () => child as never,
    });
    const events: NormalisedEvent[] = [];
    adapter.streamEvents().on('event', (e: NormalisedEvent) => events.push(e));

    await adapter.start({ sessionId: 's1', conversationId: 'c1', cwd: '/tmp', model: 'opencode/big-pickle' });

    child.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: 99,
      method: 'session/request_permission',
      params: {
        sessionId: 'ses_perm_1',
        toolCall: { title: 'Run bash' },
        options: [
          { optionId: 'always', kind: 'allow_always', name: 'Allow always' },
          { optionId: 'once', kind: 'allow_once', name: 'Allow once' },
          { optionId: 'deny', kind: 'reject_once', name: 'Deny' },
        ],
      },
    }) + '\n');

    await new Promise((r) => setImmediate(r));

    const reply = child.written.find((m) => m.id === 99);
    expect(reply).toEqual({
      jsonrpc: '2.0',
      id: 99,
      result: { outcome: { outcome: 'selected', optionId: 'once' } },
    });
    expect(events.some((e) => e.type === 'interaction_request')).toBe(false);
    await adapter.stop();
  });

  it('emits interaction_request and resolves via respondToInteraction in prompt mode', async () => {
    const child = fakeAcpChild();
    const adapter = new OpenCodeAdapter({
      interactionMode: 'prompt',
      spawn: () => child as never,
    });
    const events: NormalisedEvent[] = [];
    adapter.streamEvents().on('event', (e: NormalisedEvent) => events.push(e));

    await adapter.start({ sessionId: 's1', conversationId: 'c1', cwd: '/tmp', model: 'opencode/big-pickle' });

    child.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: 100,
      method: 'session/request_permission',
      params: {
        sessionId: 'ses_perm_1',
        toolCall: { title: 'Edit file.ts' },
        options: [
          { optionId: 'once', kind: 'allow_once', name: 'Allow once' },
          { optionId: 'session', kind: 'allow_session' },
          { optionId: 'deny', kind: 'reject_once' },
        ],
      },
    }) + '\n');

    await new Promise((r) => setImmediate(r));

    const reqEv = events.find(
      (e): e is Extract<NormalisedEvent, { type: 'interaction_request' }> => e.type === 'interaction_request',
    );
    expect(reqEv).toBeDefined();
    expect(reqEv!.payload.kind).toBe('permission');
    expect(reqEv!.payload.prompt).toContain('Edit file.ts');
    expect(reqEv!.payload.choices).toEqual([
      { id: 'once', label: 'Allow once' },
      { id: 'session', label: 'Allow for session' },
      { id: 'deny', label: 'Deny' },
    ]);

    adapter.respondToInteraction(reqEv!.payload.requestId, { selection: ['session'] });

    const reply = child.written.find((m) => m.id === 100);
    expect(reply).toEqual({
      jsonrpc: '2.0',
      id: 100,
      result: { outcome: { outcome: 'selected', optionId: 'session' } },
    });
    expect(events.some((e) => e.type === 'interaction_resolved' && e.payload.requestId === reqEv!.payload.requestId)).toBe(true);
    await adapter.stop();
  });

  it('replies JSON-RPC -32601 for inbound terminal/create', async () => {
    const child = fakeAcpChild();
    const adapter = new OpenCodeAdapter({
      interactionMode: 'bypass',
      spawn: () => child as never,
    });
    await adapter.start({ sessionId: 's1', conversationId: 'c1', cwd: '/tmp', model: 'opencode/big-pickle' });

    child.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: 101,
      method: 'terminal/create',
      params: { command: 'echo hi' },
    }) + '\n');
    await new Promise((r) => setImmediate(r));

    const reply = child.written.find((m) => m.id === 101);
    expect(reply).toEqual({
      jsonrpc: '2.0',
      id: 101,
      error: { code: -32601, message: 'method not supported: terminal/create' },
    });
    expect(reply?.result).toBeUndefined();
    await adapter.stop();
  });
});

describe('opencode ACP permission env', () => {
  async function envFor(mode: 'prompt' | 'bypass') {
    const child = fakeAcpChild();
    let env: NodeJS.ProcessEnv | undefined;
    const adapter = new OpenCodeAdapter({
      interactionMode: mode,
      spawn: ((_b: string, _a: string[], o: { env?: NodeJS.ProcessEnv }) => { env = o.env; return child; }) as never,
    });
    await adapter.start({ sessionId: 's1', conversationId: 'c1', cwd: '/tmp', model: 'opencode/big-pickle' });
    return env;
  }
  it('sets OPENCODE_PERMISSION to ask in prompt mode', async () => {
    const env = await envFor('prompt');
    expect(JSON.parse(env?.OPENCODE_PERMISSION ?? 'null')).toEqual({ edit: 'ask', bash: 'ask', webfetch: 'ask' });
  });
  it('omits OPENCODE_PERMISSION in bypass mode', async () => {
    const env = await envFor('bypass');
    expect(env?.OPENCODE_PERMISSION).toBeUndefined();
  });
});

describe('OpenCodeAdapter setPermissionMode spawn-bound ask policy', () => {
  async function connected(mode: 'bypass' | 'prompt' | 'questions', extra?: { bin?: string }) {
    const child = fakeAcpChild();
    const adapter = new OpenCodeAdapter({
      interactionMode: mode,
      spawn: () => child as never,
      ...(extra?.bin ? { bin: extra.bin } : {}),
    });
    await adapter.start({ sessionId: 's1', conversationId: 'c1', cwd: '/tmp', model: 'opencode/big-pickle' });
    return adapter;
  }

  it('rejects bypass→prompt while connected and leaves _interactionMode as bypass', async () => {
    const adapter = await connected('bypass');
    await expect(adapter.setPermissionMode('prompt')).rejects.toThrow(/bound at spawn/);
    expect((adapter as unknown as { _interactionMode: string })._interactionMode).toBe('bypass');
    await adapter.stop();
  });

  it('rejects prompt→bypass while connected', async () => {
    const adapter = await connected('prompt');
    await expect(adapter.setPermissionMode('bypass')).rejects.toThrow(/bound at spawn/);
    await adapter.stop();
  });

  it('resolves bypass→questions while connected', async () => {
    const adapter = await connected('bypass');
    await expect(adapter.setPermissionMode('questions')).resolves.toBeUndefined();
    expect((adapter as unknown as { _interactionMode: string })._interactionMode).toBe('questions');
    await adapter.stop();
  });

  it('stores any mode when not connected', async () => {
    const adapter = new OpenCodeAdapter({ interactionMode: 'bypass' });
    await expect(adapter.setPermissionMode('prompt')).resolves.toBeUndefined();
    expect((adapter as unknown as { _interactionMode: string })._interactionMode).toBe('prompt');
  });

  it('kilo (same class) rejects bypass→prompt while connected', async () => {
    const adapter = await connected('bypass', { bin: 'kilo' });
    await expect(adapter.setPermissionMode('prompt')).rejects.toThrow(/bound at spawn/);
    await adapter.stop();
  });
});
