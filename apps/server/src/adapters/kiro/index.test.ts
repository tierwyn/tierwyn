import { describe, it, expect } from 'vitest';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import { mkdirSync, writeFileSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import type { NormalisedEvent } from '@tierwyn/shared';
import { KiroAdapter } from './index.js';

type FakeProc = EventEmitter & {
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  kill: (s?: string) => void;
};

function parseLines(buf: Buffer): Record<string, unknown>[] {
  return buf.toString().split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
}

function fakeChild(opts: {
  loadSession?: boolean;
  /** If true, session/prompt is left open until the test resolves it. */
  holdPrompt?: boolean;
  engine?: 'v2' | 'v3';
  configOptions?: Array<{ id: string; category?: string; currentValue?: string }>;
  availableModes?: Array<{ id: string; name?: string }>;
  setConfigOptionNotFound?: boolean;
  failSetMode?: (modeId: string) => boolean;
} = {}): {
  proc: FakeProc;
  writes: Record<string, unknown>[];
  killed: { value: boolean };
  resolvePrompt: (id: number | string, result?: unknown, error?: unknown) => void;
  lastPromptId: { value: number | string | null };
} {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const killed = { value: false };
  const lastPromptId = { value: null as number | string | null };
  const proc = new EventEmitter() as FakeProc;
  proc.stdin = stdin; proc.stdout = stdout; proc.stderr = stderr;
  proc.kill = () => { killed.value = true; };
  const writes: Record<string, unknown>[] = [];
  const engine = opts.engine ?? 'v3';

  const reply = (id: unknown, result: unknown) => {
    stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
  };
  const fail = (id: unknown, error: unknown) => {
    stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error }) + '\n');
  };
  const notify = (method: string, params: unknown) => {
    stdout.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  };

  stdin.on('data', (d: Buffer) => {
    for (const msg of parseLines(d)) {
      writes.push(msg);
      if (msg.id === undefined) continue;
      if (msg.method === 'initialize') {
        if (engine === 'v2') {
          reply(msg.id, {
            protocolVersion: 1,
            agentCapabilities: { loadSession: Boolean(opts.loadSession) },
            agentInfo: { name: 'kiro-cli', version: '2.19.2' },
          });
        } else {
          reply(msg.id, {
            protocolVersion: 1,
            agentCapabilities: {
              loadSession: Boolean(opts.loadSession),
              _meta: { kiro: { extensionMethods: ['_kiro/mcp/resetServer'] } },
            },
            agentInfo: { name: 'Kiro CLI Agent', version: '3.5.0' },
          });
        }
      } else if (msg.method === 'session/new') {
        reply(msg.id, {
          sessionId: 'kiro-sess-1',
          ...(opts.configOptions ? { configOptions: opts.configOptions } : {}),
          ...(opts.availableModes ? { modes: { availableModes: opts.availableModes, currentModeId: opts.availableModes[0]?.id } } : {}),
        });
      } else if (msg.method === 'session/load') {
        reply(msg.id, {
          ...(opts.configOptions ? { configOptions: opts.configOptions } : {}),
          ...(opts.availableModes ? { modes: { availableModes: opts.availableModes, currentModeId: opts.availableModes[0]?.id } } : {}),
        });
      } else if (msg.method === 'session/set_config_option') {
        if (opts.setConfigOptionNotFound || engine === 'v2') {
          fail(msg.id, { code: -32601, message: 'Method not found' });
        } else {
          reply(msg.id, {});
        }
      } else if (msg.method === 'session/set_model') {
        reply(msg.id, {});
      } else if (msg.method === 'session/set_mode') {
        const modeId = (msg.params as { modeId?: string }).modeId ?? '';
        if (opts.failSetMode?.(modeId)) fail(msg.id, { code: -32000, message: 'set_mode failed' });
        else reply(msg.id, {});
      } else if (msg.method === 'session/prompt') {
        lastPromptId.value = msg.id as number;
        if (opts.holdPrompt) return;
        notify('session/update', {
          sessionId: 'kiro-sess-1',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'answer' } },
        });
        reply(msg.id, { stopReason: 'end_turn' });
      }
    }
  });

  return {
    proc,
    writes,
    killed,
    lastPromptId,
    resolvePrompt: (id, result, error) => {
      if (error) fail(id, error);
      else reply(id, result ?? { stopReason: 'end_turn' });
    },
  };
}

function collect(adapter: KiroAdapter): NormalisedEvent[] {
  const events: NormalisedEvent[] = [];
  adapter.streamEvents().on('event', (e: NormalisedEvent) => events.push(e));
  return events;
}

describe('KiroAdapter handshake', () => {
  it('sends initialize then session/new with mcpServers as an array', async () => {
    const { proc, writes } = fakeChild();
    const adapter = new KiroAdapter({ spawnFn: () => proc as never });
    await adapter.start({ sessionId: 'sx', conversationId: 'cx', cwd: '/tmp', model: 'auto' });

    const methods = writes.map((w) => w.method);
    expect(methods[0]).toBe('initialize');
    expect(methods).toContain('session/new');
    const sessionNew = writes.find((w) => w.method === 'session/new');
    const params = sessionNew?.params as { mcpServers?: unknown };
    expect(Array.isArray(params.mcpServers)).toBe(true);
    expect(params.mcpServers).toEqual([]);
  });

  it('sends no initialized notification', async () => {
    const { proc, writes } = fakeChild();
    const adapter = new KiroAdapter({ spawnFn: () => proc as never });
    await adapter.start({ sessionId: 'sx', conversationId: 'cx', cwd: '/tmp', model: 'auto' });
    expect(writes.some((w) => w.method === 'initialized')).toBe(false);
  });

  it('merges commands from both delivery paths on V2 instead of last-writer-wins', async () => {
    const { proc } = fakeChild({ engine: 'v2' });
    const adapter = new KiroAdapter({ spawnFn: () => proc as never });
    await adapter.start({ sessionId: 'sx', conversationId: 'cx', cwd: '/tmp', model: 'auto' });

    const notify = (method: string, params: unknown) => {
      proc.stdout.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
    };
    notify('session/update', {
      sessionId: 'kiro-sess-1',
      update: { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'plan', description: 'from session/update' }] },
    });
    notify('_kiro.dev/commands/available', {
      commands: [{ name: 'review', description: 'from vendor' }, { name: 'plan', description: 'vendor overrides' }],
    });
    await new Promise((r) => setImmediate(r));

    const cmds = await adapter.listCommands();
    const names = cmds.map((c) => c.name);
    expect(names).toContain('plan');
    expect(names).toContain('review');
    const plan = cmds.find((c) => c.name === 'plan');
    expect(plan?.description).toBe('vendor overrides'); // later payload wins on conflict
  });

  it('ignores _kiro.dev/* notifications when engine is v3', async () => {
    const { proc } = fakeChild({ engine: 'v3' });
    const adapter = new KiroAdapter({ spawnFn: () => proc as never });
    await adapter.start({ sessionId: 'sx', conversationId: 'cx', cwd: '/tmp', model: 'auto' });

    const notify = (method: string, params: unknown) => {
      proc.stdout.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
    };
    notify('_kiro.dev/commands/available', {
      commands: [{ name: 'review', description: 'legacy v2 command' }],
    });
    notify('_kiro.dev/metadata', {
      contextUsagePercentage: 55,
      meteringUsage: { credits: 0.25 },
    });
    await new Promise((r) => setImmediate(r));

    expect(await adapter.listCommands()).toEqual([]);
    expect(adapter.getLiveContextWindowUsage()).toEqual({});
  });

  it('passes _meta.kiro.modelId on session/new', async () => {
    const { proc, writes } = fakeChild({ engine: 'v3' });
    const adapter = new KiroAdapter({ spawnFn: () => proc as never });
    await adapter.start({ sessionId: 'sx', conversationId: 'cx', cwd: '/tmp', model: 'claude-sonnet-4.5' });

    const sessionNew = writes.find((w) => w.method === 'session/new');
    expect(sessionNew?.params).toMatchObject({
      cwd: '/tmp',
      mcpServers: [],
      _meta: { kiro: { modelId: 'claude-sonnet-4.5' } },
    });
  });

  it('uses session/set_config_option for model and effort on V3', async () => {
    const { proc, writes } = fakeChild({
      engine: 'v3',
      configOptions: [
        { id: 'model', category: 'model', currentValue: 'auto' },
        { id: 'effortLevel', category: 'thought_level', currentValue: 'medium' },
      ],
    });
    const adapter = new KiroAdapter({ spawnFn: () => proc as never });
    await adapter.start({
      sessionId: 'sx', conversationId: 'cx', cwd: '/tmp',
      model: 'claude-sonnet-4.5', effort: 'high',
    });

    const configCalls = writes.filter((w) => w.method === 'session/set_config_option');
    expect(configCalls.map((c) => c.params)).toEqual([
      { sessionId: 'kiro-sess-1', configId: 'model', value: 'claude-sonnet-4.5' },
      { sessionId: 'kiro-sess-1', configId: 'effortLevel', value: 'high' },
    ]);
    expect(writes.some((w) => w.method === 'session/set_model')).toBe(false);
  });

  it('falls back to session/set_model when set_config_option returns -32601', async () => {
    const { proc, writes } = fakeChild({ engine: 'v3', setConfigOptionNotFound: true });
    const adapter = new KiroAdapter({ spawnFn: () => proc as never });
    await adapter.start({ sessionId: 'sx', conversationId: 'cx', cwd: '/tmp', model: 'claude-sonnet-4.5' });

    expect(writes.some((w) => w.method === 'session/set_config_option')).toBe(true);
    const setModel = writes.find((w) => w.method === 'session/set_model');
    expect(setModel?.params).toMatchObject({ sessionId: 'kiro-sess-1', modelId: 'claude-sonnet-4.5' });
  });

  it('sends session/set_model with the config model on the V2 fresh path', async () => {
    const { proc, writes } = fakeChild({ engine: 'v2' });
    const adapter = new KiroAdapter({ spawnFn: () => proc as never });
    await adapter.start({ sessionId: 'sx', conversationId: 'cx', cwd: '/tmp', model: 'claude-sonnet-4.5' });
    const setModel = writes.find((w) => w.method === 'session/set_model');
    expect(setModel?.params).toMatchObject({ sessionId: 'kiro-sess-1', modelId: 'claude-sonnet-4.5' });
  });

  it('resumes via session/load and still sets model', async () => {
    const { proc, writes } = fakeChild({ loadSession: true, engine: 'v2' });
    const adapter = new KiroAdapter({ spawnFn: () => proc as never });
    await adapter.start({
      sessionId: 'sx', conversationId: 'cx', cwd: '/tmp',
      model: 'glm-5', nativeSessionId: 'saved-native-id',
    });
    expect(writes.some((w) => w.method === 'session/load')).toBe(true);
    expect(writes.some((w) => w.method === 'session/new')).toBe(false);
    const load = writes.find((w) => w.method === 'session/load');
    expect(Array.isArray((load?.params as { mcpServers?: unknown }).mcpServers)).toBe(true);
    const setModel = writes.find((w) => w.method === 'session/set_model');
    expect(setModel?.params).toMatchObject({ sessionId: 'saved-native-id', modelId: 'glm-5' });
    expect(adapter.nativeSessionId).toBe('saved-native-id');
  });

  it('does not emit session/load replay notifications that arrive before sendPrompt', async () => {
    const { proc } = fakeChild({ loadSession: true });
    const adapter = new KiroAdapter({ spawnFn: () => proc as never });
    const events = collect(adapter);
    await adapter.start({
      sessionId: 'sx', conversationId: 'cx', cwd: '/tmp',
      model: 'auto', nativeSessionId: 'saved-native-id',
    });
    proc.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'saved-native-id',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'replayed history' } },
      },
    }) + '\n');
    await new Promise((r) => setImmediate(r));
    expect(events.some((e) => e.type === 'message')).toBe(false);
  });
});

describe('KiroAdapter turn', () => {
  it('emits status:running before session/prompt is written', async () => {
    const { proc, writes } = fakeChild();
    const adapter = new KiroAdapter({ spawnFn: () => proc as never });
    const events = collect(adapter);
    await adapter.start({ sessionId: 'sx', conversationId: 'cx', cwd: '/tmp', model: 'auto' });
    const promptSeen = { runningBefore: false };
    proc.stdin.on('data', (d: Buffer) => {
      for (const msg of parseLines(d)) {
        if (msg.method === 'session/prompt') {
          promptSeen.runningBefore = events.some((e) => e.type === 'status' && e.payload.status === 'running');
        }
      }
    });
    await adapter.sendPrompt('question');
    expect(writes.some((w) => w.method === 'session/prompt')).toBe(true);
    expect(promptSeen.runningBefore).toBe(true);
  });

  it('emits message{final:true} then status:done after a chunk + end_turn', async () => {
    const { proc } = fakeChild();
    const adapter = new KiroAdapter({ spawnFn: () => proc as never });
    const events = collect(adapter);
    await adapter.start({ sessionId: 'sx', conversationId: 'cx', cwd: '/tmp', model: 'auto' });
    let ended = false;
    adapter.streamEvents().once('end', () => { ended = true; });
    await adapter.sendPrompt('question');
    expect(events.some((e) => e.type === 'message' && e.payload.chunk === 'answer')).toBe(true);
    const types = events.map((e) => e.type === 'status' ? `status:${e.payload.status}` : e.type);
    const finalIdx = events.findIndex((e) => e.type === 'message' && e.payload.final === true);
    const doneIdx = events.findIndex((e) => e.type === 'status' && e.payload.status === 'done');
    expect(finalIdx).toBeGreaterThanOrEqual(0);
    expect(doneIdx).toBeGreaterThan(finalIdx);
    expect(types).toContain('status:running');
    expect(ended).toBe(true);
  });

  it('folds _kiro.dev/metadata into the trailing status:done on V2', async () => {
    const { proc, lastPromptId } = fakeChild({ holdPrompt: true, engine: 'v2' });
    const adapter = new KiroAdapter({ spawnFn: () => proc as never });
    const events = collect(adapter);
    await adapter.start({ sessionId: 'sx', conversationId: 'cx', cwd: '/tmp', model: 'auto' });
    const promptP = adapter.sendPrompt('question');
    await new Promise((r) => setTimeout(r, 20));
    proc.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'kiro-sess-1',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'answer' } },
      },
    }) + '\n');
    proc.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      method: '_kiro.dev/metadata',
      params: { contextUsagePercentage: 42, meteringUsage: { credits: 0.05 } },
    }) + '\n');
    await new Promise((r) => setImmediate(r));
    proc.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: lastPromptId.value, result: { stopReason: 'end_turn' },
    }) + '\n');
    await promptP;
    const done = [...events].reverse().find((e) => e.type === 'status' && e.payload.status === 'done');
    expect(done && done.type === 'status' && done.payload.costUsd).toBe(0.05);
    expect(done && done.type === 'status' && done.payload.contextWindowPct).toBe(42);
  });

  it('emits error + status:error when end_turn arrives with zero chunks', async () => {
    const { proc, lastPromptId } = fakeChild({ holdPrompt: true });
    const adapter = new KiroAdapter({ spawnFn: () => proc as never });
    const events = collect(adapter);
    await adapter.start({ sessionId: 'sx', conversationId: 'cx', cwd: '/tmp', model: 'auto' });
    const promptP = adapter.sendPrompt('question');
    await new Promise((r) => setTimeout(r, 20));
    proc.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: lastPromptId.value, result: { stopReason: 'end_turn' },
    }) + '\n');
    await promptP;
    expect(events.some((e) => e.type === 'error')).toBe(true);
    expect(events.some((e) => e.type === 'status' && e.payload.status === 'error')).toBe(true);
    const err = events.find((e) => e.type === 'error');
    expect(err && err.type === 'error' && err.payload.message).toMatch(/Kiro returned no output/);
  });

  it('getLiveContextWindowUsage returns contextWindowPct after metadata on V2 and {} before', async () => {
    const { proc, lastPromptId } = fakeChild({ holdPrompt: true, engine: 'v2' });
    const adapter = new KiroAdapter({ spawnFn: () => proc as never });
    await adapter.start({ sessionId: 'sx', conversationId: 'cx', cwd: '/tmp', model: 'auto' });
    expect(adapter.getLiveContextWindowUsage()).toEqual({});
    const promptP = adapter.sendPrompt('question');
    await new Promise((r) => setTimeout(r, 20));
    proc.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      method: '_kiro.dev/metadata',
      params: { contextUsagePercentage: 17 },
    }) + '\n');
    await new Promise((r) => setImmediate(r));
    expect(adapter.getLiveContextWindowUsage()).toEqual({ contextWindowPct: 17 });
    proc.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'kiro-sess-1',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'x' } },
      },
    }) + '\n');
    proc.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: lastPromptId.value, result: { stopReason: 'end_turn' },
    }) + '\n');
    await promptP;
  });
});

describe('KiroAdapter permissions', () => {
  it('bypass mode answers session/request_permission without emitting interaction_request', async () => {
    const { proc, writes } = fakeChild();
    const adapter = new KiroAdapter({ spawnFn: () => proc as never, interactionMode: 'bypass' });
    const events = collect(adapter);
    await adapter.start({ sessionId: 'sx', conversationId: 'cx', cwd: '/tmp', model: 'auto' });
    proc.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: 99,
      method: 'session/request_permission',
      params: {
        description: 'Write?',
        options: [
          { optionId: 'reject_once', kind: 'reject_once' },
          { optionId: 'allow_once', kind: 'allow_once' },
        ],
      },
    }) + '\n');
    await new Promise((r) => setImmediate(r));
    expect(events.some((e) => e.type === 'interaction_request')).toBe(false);
    const reply = writes.find((w) => w.id === 99);
    expect(reply).toMatchObject({ result: { outcome: { outcome: 'selected', optionId: 'allow_once' } } });
  });

  it('bypass mode cancels when only allow_always is offered', async () => {
    const { proc, writes } = fakeChild();
    const adapter = new KiroAdapter({ spawnFn: () => proc as never, interactionMode: 'bypass' });
    await adapter.start({ sessionId: 'sx', conversationId: 'cx', cwd: '/tmp', model: 'auto' });
    proc.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: 97,
      method: 'session/request_permission',
      params: {
        description: 'Write?',
        options: [
          { optionId: 'allow_always', kind: 'allow_always' },
          { optionId: 'reject_once', kind: 'reject_once' },
        ],
      },
    }) + '\n');
    await new Promise((r) => setImmediate(r));
    const reply = writes.find((w) => w.id === 97);
    expect(reply).toMatchObject({ result: { outcome: { outcome: 'cancelled' } } });
  });

  it('questions mode answers session/request_permission without emitting interaction_request', async () => {
    const { proc, writes } = fakeChild();
    const adapter = new KiroAdapter({ spawnFn: () => proc as never, interactionMode: 'questions' });
    const events = collect(adapter);
    await adapter.start({ sessionId: 'sx', conversationId: 'cx', cwd: '/tmp', model: 'auto' });
    proc.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: 98,
      method: 'session/request_permission',
      params: {
        description: 'Write?',
        options: [
          { optionId: 'reject_once', kind: 'reject_once' },
          { optionId: 'allow_once', kind: 'allow_once' },
        ],
      },
    }) + '\n');
    await new Promise((r) => setImmediate(r));
    expect(events.some((e) => e.type === 'interaction_request')).toBe(false);
    const reply = writes.find((w) => w.id === 98);
    expect(reply).toMatchObject({ result: { outcome: { outcome: 'selected', optionId: 'allow_once' } } });
  });

  it('prompt mode emits interaction_request; respondToInteraction writes selected', async () => {
    const { proc, writes } = fakeChild();
    const adapter = new KiroAdapter({ spawnFn: () => proc as never, interactionMode: 'prompt' });
    const events = collect(adapter);
    await adapter.start({ sessionId: 'sx', conversationId: 'cx', cwd: '/tmp', model: 'auto' });
    proc.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: 77,
      method: 'session/request_permission',
      params: {
        description: 'Write to file?',
        options: [
          { optionId: 'allow_once', kind: 'allow_once', label: 'Allow once' },
          { optionId: 'reject_once', kind: 'reject_once', label: 'Deny' },
        ],
      },
    }) + '\n');
    await new Promise((r) => setImmediate(r));
    const req = events.find((e) => e.type === 'interaction_request');
    expect(req).toBeDefined();
    expect(events.some((e) => e.type === 'status' && e.payload.status === 'waiting')).toBe(true);
    adapter.respondToInteraction(
      (req as Extract<NormalisedEvent, { type: 'interaction_request' }>).payload.requestId,
      { selection: ['allow_once'] },
    );
    expect(events.some((e) => e.type === 'interaction_resolved')).toBe(true);
    expect(events.some((e) => e.type === 'status' && e.payload.status === 'running')).toBe(true);
    const reply = writes.find((w) => w.id === 77);
    expect(reply).toMatchObject({ result: { outcome: { outcome: 'selected', optionId: 'allow_once' } } });
  });

  it('stop() with a pending permission writes cancelled (double-L), never cancel', async () => {
    const { proc, writes } = fakeChild();
    const adapter = new KiroAdapter({ spawnFn: () => proc as never, interactionMode: 'prompt' });
    await adapter.start({ sessionId: 'sx', conversationId: 'cx', cwd: '/tmp', model: 'auto' });
    proc.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: 55,
      method: 'session/request_permission',
      params: { options: [{ optionId: 'allow_once', kind: 'allow_once' }] },
    }) + '\n');
    await new Promise((r) => setImmediate(r));
    await adapter.stop();
    const reply = writes.find((w) => w.id === 55);
    expect(JSON.stringify(reply)).not.toMatch(/"cancel"/);
    expect(reply).toMatchObject({ result: { outcome: { outcome: 'cancelled' } } });
  });
});

describe('KiroAdapter lifecycle', () => {
  it('interruptTurn writes session/cancel, does not kill or emit end, and sendPrompt soft-ends', async () => {
    const { proc, writes, killed, lastPromptId } = fakeChild({ holdPrompt: true });
    const adapter = new KiroAdapter({ spawnFn: () => proc as never });
    const events = collect(adapter);
    await adapter.start({ sessionId: 'sx', conversationId: 'cx', cwd: '/tmp', model: 'auto' });

    let ended = false;
    adapter.streamEvents().on('end', () => { ended = true; });
    const promptP = adapter.sendPrompt('spawn and wait');
    await new Promise((r) => setTimeout(r, 20));
    adapter.interruptTurn();
    await new Promise((r) => setImmediate(r));
    expect(writes.some((w) => w.method === 'session/cancel' && w.id === undefined)).toBe(true);
    proc.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: lastPromptId.value, result: { stopReason: 'cancelled' },
    }) + '\n');
    await promptP;

    expect(killed.value).toBe(false);
    expect(ended).toBe(true); // no getNextSteer → sendPrompt emits end on the soft path
    expect(events.some((e) => e.type === 'status' && e.payload.status === 'done')).toBe(true);
    expect(events.some((e) => e.type === 'error')).toBe(false);
    expect(events.some((e) => e.type === 'status' && e.payload.status === 'error')).toBe(false);
  });

  it('stop() writes session/cancel, emits status:idle then end, and kills the child', async () => {
    const { proc, writes, killed } = fakeChild();
    const adapter = new KiroAdapter({ spawnFn: () => proc as never });
    const events = collect(adapter);
    await adapter.start({ sessionId: 'sx', conversationId: 'cx', cwd: '/tmp', model: 'auto' });
    let ended = false;
    adapter.streamEvents().once('end', () => { ended = true; });
    await adapter.stop();
    expect(writes.some((w) => w.method === 'session/cancel')).toBe(true);
    expect(events.some((e) => e.type === 'status' && e.payload.status === 'idle')).toBe(true);
    expect(ended).toBe(true);
    expect(killed.value).toBe(true);
  });

  it('getNextSteer returning a value writes a second session/prompt; null emits end once', async () => {
    const { proc, writes } = fakeChild();
    const adapter = new KiroAdapter({ spawnFn: () => proc as never });
    const queue: ({ text: string } | null)[] = [{ text: 'follow-up' }, null];
    await adapter.start({
      sessionId: 'sx', conversationId: 'cx', cwd: '/tmp',
      model: 'auto', getNextSteer: async () => queue.shift() ?? null,
    });
    let endCount = 0;
    adapter.streamEvents().on('end', () => { endCount++; });
    await adapter.sendPrompt('initial');
    await new Promise((r) => setTimeout(r, 50));
    const promptTexts = writes
      .filter((c) => c.method === 'session/prompt')
      .flatMap((c) => ((c.params as { prompt?: { text: string }[] }).prompt ?? []).map((p) => p.text));
    expect(promptTexts).toEqual(['initial', 'follow-up']);
    expect(endCount).toBe(1);
  });
});

describe('KiroAdapter prompt options', () => {
  it('spawns kiro-cli acp without --effort or --trust-all-tools', async () => {
    const { proc } = fakeChild();
    const spawnCalls: string[][] = [];
    const adapter = new KiroAdapter({
      spawnFn: (_cmd, args) => {
        spawnCalls.push(args);
        return proc as never;
      },
    });
    await adapter.start({
      sessionId: 'sx', conversationId: 'cx', cwd: '/tmp', model: 'auto',
      effort: 'high', options: { trustAllTools: true },
    });
    expect(spawnCalls[0]).toEqual(['acp']);
  });

  it('changes effort per-turn via session/set_config_option without respawning on V3', async () => {
    const { proc, writes } = fakeChild({
      engine: 'v3',
      configOptions: [
        { id: 'model', category: 'model' },
        { id: 'effortLevel', category: 'thought_level' },
      ],
    });
    const spawnCalls: string[][] = [];
    const adapter = new KiroAdapter({
      spawnFn: (_cmd, args) => {
        spawnCalls.push(args);
        return proc as never;
      },
    });
    await adapter.start({ sessionId: 'sx', conversationId: 'cx', cwd: '/tmp', model: 'auto', effort: 'high' });
    expect(spawnCalls).toHaveLength(1);

    await adapter.sendPrompt('question', undefined, undefined, undefined, { effort: 'max' });
    expect(spawnCalls).toHaveLength(1);

    await adapter.sendPrompt('follow-up');
    expect(spawnCalls).toHaveLength(1);

    const effortCalls = writes
      .filter((w) => w.method === 'session/set_config_option' && (w.params as { configId?: string }).configId === 'effortLevel')
      .map((w) => (w.params as { value?: string }).value);
    expect(effortCalls).toEqual(['high', 'max', 'high']);
  });

  it('runCommand forwards effort options via session/set_config_option without respawning', async () => {
    const { proc, writes } = fakeChild({ engine: 'v3' });
    const spawnCalls: string[][] = [];
    const adapter = new KiroAdapter({
      spawnFn: (_cmd, args) => {
        spawnCalls.push(args);
        return proc as never;
      },
    });
    await adapter.start({ sessionId: 'sx', conversationId: 'cx', cwd: '/tmp', model: 'auto' });
    await adapter.runCommand('plan', undefined, { effort: 'low' });
    expect(spawnCalls).toHaveLength(1);
    const effortCall = writes.find(
      (w) => w.method === 'session/set_config_option' && (w.params as { configId?: string }).configId === 'effortLevel',
    );
    expect(effortCall?.params).toEqual({ sessionId: 'kiro-sess-1', configId: 'effortLevel', value: 'low' });
  });

  it('trustAllTools prompt option auto-approves permission requests without respawning', async () => {
    const { proc, writes, lastPromptId, resolvePrompt } = fakeChild({ holdPrompt: true });
    const spawnCalls: string[][] = [];
    const adapter = new KiroAdapter({
      spawnFn: (_cmd, args) => {
        spawnCalls.push(args);
        return proc as never;
      },
      interactionMode: 'prompt',
    });
    const events = collect(adapter);
    await adapter.start({ sessionId: 'sx', conversationId: 'cx', cwd: '/tmp', model: 'auto' });

    const promptP = adapter.sendPrompt('run tool', undefined, undefined, undefined, { trustAllTools: true });
    await new Promise((r) => setImmediate(r));

    proc.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: 88,
      method: 'session/request_permission',
      params: {
        description: 'Run shell command?',
        options: [
          { optionId: 'reject', kind: 'reject_once' },
          { optionId: 'accept', kind: 'allow_once' },
        ],
      },
    }) + '\n');
    await new Promise((r) => setImmediate(r));

    expect(spawnCalls).toHaveLength(1);
    expect(events.some((e) => e.type === 'interaction_request')).toBe(false);
    const reply = writes.find((w) => w.id === 88);
    expect(reply).toMatchObject({ result: { outcome: { outcome: 'selected', optionId: 'accept' } } });

    proc.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: 'kiro-sess-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } },
    }) + '\n');
    resolvePrompt(lastPromptId.value as number);
    await promptP;
  });

  it('switches to bypass mode for per-turn trustAllTools on V3 and restores default mode in finally', async () => {
    const { proc, writes } = fakeChild({
      engine: 'v3',
      availableModes: [{ id: 'default' }, { id: 'bypass' }],
    });
    const adapter = new KiroAdapter({
      spawnFn: () => proc as never,
      interactionMode: 'prompt',
    });
    await adapter.start({ sessionId: 'sx', conversationId: 'cx', cwd: '/tmp', model: 'auto' });

    await adapter.sendPrompt('run tool', undefined, undefined, undefined, { trustAllTools: true });

    const setModeCalls = writes
      .filter((w) => w.method === 'session/set_mode')
      .map((w) => w.params);
    expect(setModeCalls).toEqual([
      { sessionId: 'kiro-sess-1', modeId: 'bypass' },
      { sessionId: 'kiro-sess-1', modeId: 'default' },
    ]);

    const firstSetModeIdx = writes.findIndex((w) => w.method === 'session/set_mode');
    const promptIdx = writes.findIndex((w) => w.method === 'session/prompt');
    const lastSetModeIdx = writes.map((w) => w.method).lastIndexOf('session/set_mode');
    expect(firstSetModeIdx).toBeLessThan(promptIdx);
    expect(lastSetModeIdx).toBeGreaterThan(promptIdx);
  });

  it('kills ACP when trustAllTools restore set_mode rejects', async () => {
    const { proc, writes, killed } = fakeChild({
      engine: 'v3',
      availableModes: [{ id: 'default' }, { id: 'bypass' }],
      failSetMode: (modeId) => modeId === 'default',
    });
    const adapter = new KiroAdapter({
      spawnFn: () => proc as never,
      interactionMode: 'prompt',
    });
    const events = collect(adapter);
    await adapter.start({ sessionId: 'sx', conversationId: 'cx', cwd: '/tmp', model: 'auto' });
    await adapter.sendPrompt('run tool', undefined, undefined, undefined, { trustAllTools: true });

    expect(killed.value).toBe(true);
    expect(writes.filter((w) => w.method === 'session/set_mode').map((w) => (w.params as { modeId: string }).modeId)).toEqual(['bypass', 'default']);
    expect(events.some((e) => e.type === 'error' && /could not restore permission mode/.test(String((e as { payload: { message?: string } }).payload.message)))).toBe(true);
  });

  it('rejects setPermissionMode when live set_mode fails', async () => {
    const { proc } = fakeChild({
      engine: 'v3',
      availableModes: [{ id: 'default' }, { id: 'bypass' }],
      failSetMode: (modeId) => modeId === 'bypass',
    });
    const adapter = new KiroAdapter({
      spawnFn: () => proc as never,
      interactionMode: 'prompt',
    });
    await adapter.start({ sessionId: 'sx', conversationId: 'cx', cwd: '/tmp', model: 'auto' });
    await expect(adapter.setPermissionMode('bypass')).rejects.toThrow(/set_mode failed/);
  });

  it('does not persist trustAllTools from start() so finally restores default mode and follow-ups prompt', async () => {
    const { proc, writes } = fakeChild({
      engine: 'v3',
      availableModes: [{ id: 'default' }, { id: 'bypass' }],
    });
    const adapter = new KiroAdapter({
      spawnFn: () => proc as never,
      interactionMode: 'prompt',
    });
    const events = collect(adapter);
    await adapter.start({
      sessionId: 'sx', conversationId: 'cx', cwd: '/tmp', model: 'auto',
      options: { trustAllTools: true },
    });

    await adapter.sendPrompt('run tool', undefined, undefined, undefined, { trustAllTools: true });

    const setModeCalls = writes
      .filter((w) => w.method === 'session/set_mode')
      .map((w) => w.params);
    expect(setModeCalls).toEqual([
      { sessionId: 'kiro-sess-1', modeId: 'bypass' },
      { sessionId: 'kiro-sess-1', modeId: 'default' },
    ]);

    // A permission request arriving after sendPrompt finishes (e.g. queued follow-up / subagent_notify)
    // must prompt the operator rather than auto-approving.
    proc.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: 99,
      method: 'session/request_permission',
      params: {
        description: 'Run follow-up shell command?',
        options: [
          { optionId: 'reject', kind: 'reject_once' },
          { optionId: 'accept', kind: 'allow_once' },
        ],
      },
    }) + '\n');
    await new Promise((r) => setImmediate(r));

    expect(events.some((e) => e.type === 'interaction_request')).toBe(true);
    expect(writes.find((w) => w.id === 99)).toBeUndefined();
  });
});

describe('KiroAdapter native session files', () => {
  it('isNativeSessionAvailable is true only for ~/.kiro/sessions/cli/<id>.json', async () => {
    const home = join(tmpdir(), `kiro-home-${Date.now()}`);
    mkdirSync(join(home, 'sessions', 'cli'), { recursive: true });
    writeFileSync(join(home, 'sessions', 'cli', 'abc.json'), '{}');
    const adapter = new KiroAdapter({ spawnFn: () => fakeChild().proc as never, kiroHome: home });
    expect(await adapter.isNativeSessionAvailable('abc')).toBe(true);
    expect(await adapter.isNativeSessionAvailable('nope')).toBe(false);
    expect(await adapter.isNativeSessionAvailable('')).toBe(false);
    rmSync(home, { recursive: true, force: true });
  });
});

describe('KiroAdapter ACP subagents & stopHelper', () => {
  it('initialize advertises clientCapabilities.subagents', async () => {
    const { proc, writes } = fakeChild();
    const adapter = new KiroAdapter({ spawnFn: () => proc as never });
    await adapter.start({ sessionId: 'sx', conversationId: 'cx', cwd: '/tmp', model: 'auto' });

    const initReq = writes.find((w) => w.method === 'initialize');
    expect((initReq?.params as { clientCapabilities?: unknown })?.clientCapabilities).toEqual({
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false,
      subagents: {},
    });
  });

  it('subagent_update emits helper event and stopHelper cancels child sessionId', async () => {
    const { proc, writes, lastPromptId, resolvePrompt } = fakeChild({ holdPrompt: true });
    const adapter = new KiroAdapter({ spawnFn: () => proc as never });
    const events = collect(adapter);
    await adapter.start({ sessionId: 'sx', conversationId: 'cx', cwd: '/tmp', model: 'auto' });

    const promptP = adapter.sendPrompt('run helper');
    await new Promise((r) => setImmediate(r));

    proc.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'kiro-sess-1',
        update: {
          sessionUpdate: 'subagent_update',
          sessionId: 'child-kiro-1',
          title: 'Explore',
          description: 'Scan files',
          status: 'running',
          capabilities: { cancel: true },
        },
      },
    }) + '\n');
    await new Promise((r) => setImmediate(r));

    const helperEv = events.find((e) => e.type === 'helper');
    expect(helperEv).toBeDefined();
    expect(helperEv?.type === 'helper' && helperEv.payload.taskId).toBe('child-kiro-1');

    await adapter.stopHelper('child-kiro-1');
    await new Promise((r) => setImmediate(r));
    const cancelMsg = writes.find((w) => w.method === 'session/cancel');
    expect(cancelMsg?.params).toEqual({ sessionId: 'child-kiro-1' });

    proc.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: 'kiro-sess-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } } },
    }) + '\n');
    resolvePrompt(lastPromptId.value as number);
    await promptP;
  });

  it('stopHelper throws no_live_query before start() and after stop()', async () => {
    const adapter = new KiroAdapter({ spawnFn: () => fakeChild().proc as never });
    await expect(adapter.stopHelper('child-1')).rejects.toThrow('no_live_query');
    await adapter.start({ sessionId: 'sx', conversationId: 'cx', cwd: '/tmp', model: 'auto' });
    await adapter.stop();
    await expect(adapter.stopHelper('child-1')).rejects.toThrow('no_live_query');
  });
});

describe('KiroAdapter live MCP status & _meta.kiro.consent', () => {
  it('mcpStatus throws no_live_query when not started and after stop()', async () => {
    const adapter = new KiroAdapter({ spawnFn: () => fakeChild().proc as never });
    await expect(adapter.mcpStatus()).rejects.toThrow('no_live_query');
    await adapter.start({ sessionId: 'sx', conversationId: 'cx', cwd: '/tmp', model: 'auto' });
    expect(await adapter.mcpStatus()).toEqual([]);
    await adapter.stop();
    await expect(adapter.mcpStatus()).rejects.toThrow('no_live_query');
  });

  it('mcpStatus returns latest _kiro/mcp/status snapshot and tags injected servers as tierwyn', async () => {
    const { proc } = fakeChild({ engine: 'v3' });
    const adapter = new KiroAdapter({ spawnFn: () => proc as never });
    await adapter.start({
      sessionId: 'sx',
      conversationId: 'cx',
      cwd: '/tmp',
      model: 'auto',
      mcpServers: [{
        id: 'tierwyn-docs',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', 'docs-mcp'],
        env: {},
        headers: {},
        secretEnvKeys: [],
        secretHeaderKeys: [],
      }],
    });

    proc.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      method: '_kiro/mcp/status',
      params: {
        servers: [
          { name: 'tierwyn-docs', status: 'pending' },
          { name: 'local-git', status: 'connected', toolCount: 3 },
        ],
      },
    }) + '\n');
    await new Promise((r) => setImmediate(r));

    expect(await adapter.mcpStatus()).toEqual([
      { name: 'tierwyn-docs', status: 'pending', source: 'tierwyn' },
      { name: 'local-git', status: 'connected', source: 'native', toolCount: 3 },
    ]);

    // Later snapshot replaces earlier snapshot cleanly.
    proc.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      method: '_kiro/mcp/status',
      params: {
        servers: [
          { name: 'tierwyn-docs', status: 'connected', toolCount: 5 },
          { name: 'local-git', status: 'failed' },
        ],
      },
    }) + '\n');
    await new Promise((r) => setImmediate(r));

    const snapshot = await adapter.mcpStatus();
    expect(snapshot).toEqual([
      { name: 'tierwyn-docs', status: 'connected', source: 'tierwyn', toolCount: 5 },
      { name: 'local-git', status: 'failed', source: 'native' },
    ]);

    // Shallow copy: mutating returned array/rows does not affect cached snapshot.
    snapshot[0].status = 'disabled';
    snapshot.pop();
    expect(await adapter.mcpStatus()).toEqual([
      { name: 'tierwyn-docs', status: 'connected', source: 'tierwyn', toolCount: 5 },
      { name: 'local-git', status: 'failed', source: 'native' },
    ]);
  });

  it('preserves _meta.kiro.consent on permissionSelected when selected option carries consent metadata', async () => {
    const { proc, writes } = fakeChild({ engine: 'v3' });
    const adapter = new KiroAdapter({ spawnFn: () => proc as never, interactionMode: 'prompt' });
    const events = collect(adapter);
    await adapter.start({ sessionId: 'sx', conversationId: 'cx', cwd: '/tmp', model: 'auto' });

    const consent = { scope: 'workspace', tool: 'fs_write', remember: true };
    proc.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: 101,
      method: 'session/request_permission',
      params: {
        description: 'Write file?',
        options: [
          { optionId: 'allow_once', kind: 'allow_once', name: 'Allow once' },
          { optionId: 'allow_always', kind: 'allow_always', name: 'Allow always', _meta: { kiro: { consent } } },
          { optionId: 'reject_once', kind: 'reject_once', name: 'Deny' },
        ],
      },
    }) + '\n');
    await new Promise((r) => setImmediate(r));

    const req = events.find((e) => e.type === 'interaction_request') as Extract<NormalisedEvent, { type: 'interaction_request' }>;
    expect(req).toBeDefined();
    expect(req.payload.choices?.map((c) => c.label)).toEqual(['Allow once', 'Allow always', 'Deny']);

    adapter.respondToInteraction(req.payload.requestId, { selection: ['allow_always'] });
    const reply = writes.find((w) => w.id === 101);
    expect(reply).toMatchObject({
      result: {
        outcome: { outcome: 'selected', optionId: 'allow_always' },
        _meta: { kiro: { consent } },
      },
    });
  });

  it('preserves _meta.kiro.consent from request-level consent choices and omits it on reject', async () => {
    const { proc, writes } = fakeChild({ engine: 'v3' });
    const adapter = new KiroAdapter({ spawnFn: () => proc as never, interactionMode: 'prompt' });
    const events = collect(adapter);
    await adapter.start({ sessionId: 'sx', conversationId: 'cx', cwd: '/tmp', model: 'auto' });

    const choiceConsent = { scope: 'session', pattern: 'npm test' };
    proc.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: 102,
      method: 'session/request_permission',
      params: {
        description: 'Run command?',
        options: [
          { optionId: 'allow_session', kind: 'allow_session', label: 'Allow for session' },
          { optionId: 'reject_once', kind: 'reject_once', label: 'Deny' },
        ],
        _meta: {
          kiro: {
            consent: {
              choices: [
                { optionId: 'allow_session', consent: choiceConsent },
              ],
            },
          },
        },
      },
    }) + '\n');
    await new Promise((r) => setImmediate(r));

    const req1 = events.find((e) => e.type === 'interaction_request') as Extract<NormalisedEvent, { type: 'interaction_request' }>;
    adapter.respondToInteraction(req1.payload.requestId, { selection: ['allow_session'] });
    const reply1 = writes.find((w) => w.id === 102);
    expect(reply1).toMatchObject({
      result: {
        outcome: { outcome: 'selected', optionId: 'allow_session' },
        _meta: { kiro: { consent: choiceConsent } },
      },
    });

    // Reject should not attach consent metadata.
    proc.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: 103,
      method: 'session/request_permission',
      params: {
        description: 'Run command?',
        options: [
          { optionId: 'allow_always', kind: 'allow_always', label: 'Allow always' },
          { optionId: 'reject_once', kind: 'reject_once', label: 'Deny' },
        ],
        _meta: {
          kiro: {
            consent: { scope: 'workspace' },
          },
        },
      },
    }) + '\n');
    await new Promise((r) => setImmediate(r));

    const req2 = events.filter((e) => e.type === 'interaction_request')[1] as Extract<NormalisedEvent, { type: 'interaction_request' }>;
    adapter.respondToInteraction(req2.payload.requestId, { selection: ['reject_once'] });
    const reply2 = writes.find((w) => w.id === 103);
    expect(reply2).toMatchObject({
      result: {
        outcome: { outcome: 'selected', optionId: 'reject_once' },
      },
    });
    expect((reply2?.result as Record<string, unknown>)?._meta).toBeUndefined();
  });
});
