import { describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { PassThrough } from 'stream';
import type { NormalisedEvent } from '@tierwyn/shared';
import { DeepSeekAdapter, ensurePiAiProviderPatch, resolveDeepSeekReasoningEffort } from './index.js';
import { assistantDisabledRows } from './assistantPatch.js';
import { toDeepSeekMcpPatch } from '../../mcp/inject.js';

const STEER_PLUGIN_DIR = join(dirname(fileURLToPath(import.meta.url)), 'steer-plugin');
const STEER_PATCH = join(STEER_PLUGIN_DIR, 'cordis.patch.yml');
const STEER_JS = join(STEER_PLUGIN_DIR, 'index.js');

/** What `dsh --dump-config` prints once the lockdown patch holds. */
const lockedDump = (superLockdown: boolean) => assistantDisabledRows(superLockdown)
  .map((id) => `- id: ${id}\n  name: '@deepseek-ai/dsh-${id}'\n  disabled: true\n`).join('')
  + (superLockdown ? '' : "- id: tool-web\n  name: '@deepseek-ai/dsh-tool-web'\n");

type Scripted = EventEmitter & {
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  kill: () => void;
};

function scriptedChild(opts: { holdPrompt?: boolean } = {}) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const proc = new EventEmitter() as Scripted;
  proc.stdin = stdin;
  proc.stdout = stdout;
  proc.stderr = stderr;
  proc.kill = () => {};

  let promptAck: (() => void) | null = null;
  const promptWaiters: Array<(cmd: Record<string, unknown>) => void> = [];
  const queuedPrompts: Record<string, unknown>[] = [];
  const queryWaiters: Array<(cmd: Record<string, unknown>) => void> = [];
  const queuedQueries: Record<string, unknown>[] = [];

  function waitForPrompt(): Promise<Record<string, unknown>> {
    const queued = queuedPrompts.shift();
    if (queued) return Promise.resolve(queued);
    return new Promise((res) => { promptWaiters.push(res); });
  }

  function waitForQuery(): Promise<Record<string, unknown>> {
    const queued = queuedQueries.shift();
    if (queued) return Promise.resolve(queued);
    return new Promise((res) => { queryWaiters.push(res); });
  }

  stdin.on('data', (d: Buffer) => {
    for (const line of d.toString().split('\n')) {
      if (!line.trim()) continue;
      let cmd: Record<string, unknown>;
      try { cmd = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
      if (cmd.id === undefined || cmd.id === null) continue;
      if (cmd.method === 'initialize') {
        stdout.write(JSON.stringify({
          jsonrpc: '2.0', id: cmd.id,
          result: { serverInfo: { name: 'deepseek-harness-sdk-runtime', version: '0.0.1' } },
        }) + '\n');
      } else if (cmd.method === 'session/prompt') {
        const waiter = promptWaiters.shift();
        if (waiter) waiter(cmd);
        else queuedPrompts.push(cmd);
        const ack = () => {
          stdout.write(JSON.stringify({ jsonrpc: '2.0', id: cmd.id, result: { messageId: 'm1' } }) + '\n');
        };
        if (opts.holdPrompt) promptAck = ack;
        else ack();
      } else if (cmd.method === 'session/query') {
        const waiter = queryWaiters.shift();
        if (waiter) waiter(cmd);
        else queuedQueries.push(cmd);
        stdout.write(JSON.stringify({
          jsonrpc: '2.0', id: cmd.id,
          result: { kind: 'command', execution: { status: 'ok' } },
        }) + '\n');
      } else {
        stdout.write(JSON.stringify({ jsonrpc: '2.0', id: cmd.id, result: {} }) + '\n');
      }
    }
  });

  return {
    proc,
    promptPromise: waitForPrompt(),
    ackPrompt: () => promptAck?.(),
    waitForPrompt,
    waitForQuery,
  };
}

function emitNotification(stdout: PassThrough, method: string, params: Record<string, unknown>): void {
  stdout.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
}

function emitEvent(stdout: PassThrough, sessionId: string, event: Record<string, unknown>): void {
  emitNotification(stdout, 'session.event', { sessionId, event });
}

const CFG = {
  sessionId: 'sx',
  conversationId: 'c',
  cwd: '/tmp',
  model: 'deepseek-official/deepseek-chat',
};

async function boot(adapter: DeepSeekAdapter, child: Scripted): Promise<void> {
  await adapter.start(CFG);
  child.emit('spawn');
}

describe('DeepSeekAdapter', () => {
  it('resolves sendPrompt when turn/end arrives before the session/prompt ack', async () => {
    const { proc: child, promptPromise, ackPrompt } = scriptedChild({ holdPrompt: true });
    const adapter = new DeepSeekAdapter({ spawnFn: () => child as never });
    await boot(adapter, child);

    const done = adapter.sendPrompt('hello');
    await promptPromise;
    emitEvent(child.stdout, 'sx', { type: 'turn/end', turn: 1 });
    ackPrompt();
    await done;
  });

  it('streams a full turn and emits done with usage', async () => {
    const { proc: child, promptPromise } = scriptedChild();
    const adapter = new DeepSeekAdapter({ spawnFn: () => child as never });
    const events: NormalisedEvent[] = [];
    adapter.streamEvents().on('event', (e) => events.push(e));
    await boot(adapter, child);

    let ended = false;
    adapter.streamEvents().once('end', () => { ended = true; });
    const done = adapter.sendPrompt('hello');
    await promptPromise;
    emitEvent(child.stdout, 'sx', { type: 'turn/start', turn: 1 });
    emitEvent(child.stdout, 'sx', { type: 'assistant/chunk', chunk: { type: 'text-delta', index: 0, text: 'hi' } });
    emitEvent(child.stdout, 'sx', {
      type: 'assistant/message',
      message: { content: [{ type: 'text', text: 'hi' }] },
      usage: { inputTokens: 10, outputTokens: 5 },
    });
    emitEvent(child.stdout, 'sx', { type: 'turn/end', turn: 1 });
    await done;

    const statuses = events.filter((e) => e.type === 'status').map((e) => e.type === 'status' ? e.payload.status : '');
    expect(statuses[0]).toBe('running');
    expect(statuses[statuses.length - 1]).toBe('done');
    expect(events.some((e) => e.type === 'message' && e.payload.chunk === 'hi')).toBe(true);
    const last = [...events].reverse().find((e) => e.type === 'status');
    expect(last && last.type === 'status' && last.payload.inputTokens).toBe(10);
    expect(last && last.type === 'status' && last.payload.contextWindowPct).toBe(0);
    expect(ended).toBe(true);
  });

  it('emits the complete message text when a turn streams no text-delta chunks', async () => {
    const { proc: child, promptPromise } = scriptedChild();
    const adapter = new DeepSeekAdapter({ spawnFn: () => child as never });
    const events: NormalisedEvent[] = [];
    adapter.streamEvents().on('event', (e) => events.push(e));
    await boot(adapter, child);

    const done = adapter.sendPrompt('hello');
    await promptPromise;
    emitEvent(child.stdout, 'sx', { type: 'turn/start', turn: 1 });
    emitEvent(child.stdout, 'sx', {
      type: 'assistant/message',
      message: { content: [{ type: 'text', text: 'pong' }] },
      usage: { inputTokens: 10, outputTokens: 3 },
    });
    emitEvent(child.stdout, 'sx', { type: 'turn/end', turn: 1 });
    await done;

    const messages = events.filter((e) => e.type === 'message')
      .map((e) => (e.type === 'message' ? e.payload : null));
    expect(messages).toEqual([{ chunk: 'pong', final: true }]);
  });

  it('re-arms content capture after a streamed step so an unstreamed later step still shows', async () => {
    const { proc: child, promptPromise } = scriptedChild();
    const adapter = new DeepSeekAdapter({ spawnFn: () => child as never });
    const events: NormalisedEvent[] = [];
    adapter.streamEvents().on('event', (e) => events.push(e));
    await boot(adapter, child);

    const done = adapter.sendPrompt('hello');
    await promptPromise;
    emitEvent(child.stdout, 'sx', { type: 'turn/start', turn: 1 });
    emitEvent(child.stdout, 'sx', { type: 'assistant/chunk', chunk: { type: 'text-delta', index: 0, text: 'hi' } });
    emitEvent(child.stdout, 'sx', {
      type: 'assistant/message',
      message: { content: [{ type: 'text', text: 'hi' }] },
    });
    emitEvent(child.stdout, 'sx', {
      type: 'assistant/message',
      message: { content: [{ type: 'text', text: 'done now' }] },
    });
    emitEvent(child.stdout, 'sx', { type: 'turn/end', turn: 1 });
    await done;

    const chunks = events.filter((e) => e.type === 'message')
      .map((e) => (e.type === 'message' ? e.payload.chunk : ''));
    expect(chunks).toEqual(['hi', '', 'done now']);
  });

  it('computes contextWindowPct and surfaces getLiveContextWindowUsage', async () => {
    const { proc: child, promptPromise } = scriptedChild();
    const adapter = new DeepSeekAdapter({ spawnFn: () => child as never });
    const events: NormalisedEvent[] = [];
    adapter.streamEvents().on('event', (e) => events.push(e));
    await adapter.start({
      sessionId: 'sx',
      conversationId: 'c',
      cwd: '/tmp',
      model: 'z.ai/GLM-5.3',
    });
    child.emit('spawn');

    expect(adapter.getLiveContextWindowUsage()).toEqual({});

    const done = adapter.sendPrompt('hello');
    await promptPromise;
    emitEvent(child.stdout, 'sx', { type: 'turn/start', turn: 1 });
    emitEvent(child.stdout, 'sx', {
      type: 'assistant/message',
      message: { content: [{ type: 'text', text: 'hi' }] },
      usage: { inputTokens: 250_000, outputTokens: 1000, cacheReadTokens: 50_000 },
    });

    // Mid-turn occupancy: 300,000 / 1,000,000 = 30%
    expect(adapter.getLiveContextWindowUsage()).toEqual({
      contextWindowPct: 30,
      contextWindowSize: 1_000_000,
    });

    emitEvent(child.stdout, 'sx', { type: 'turn/end', turn: 1 });
    await done;

    const last = [...events].reverse().find((e) => e.type === 'status');
    expect(last && last.type === 'status' && last.payload.contextWindowPct).toBe(30);
  });

  it('maps live SessionEvent envelopes (data.*) into named tools and prose', async () => {
    const { proc: child, promptPromise } = scriptedChild();
    const adapter = new DeepSeekAdapter({ spawnFn: () => child as never });
    const events: NormalisedEvent[] = [];
    adapter.streamEvents().on('event', (e) => events.push(e));
    await boot(adapter, child);

    const done = adapter.sendPrompt('hello');
    await promptPromise;
    emitEvent(child.stdout, 'sx', { type: 'turn/start', seq: 1, time: 1, data: { turn: 1 } });
    emitEvent(child.stdout, 'sx', {
      type: 'assistant/chunk', seq: 2, time: 1,
      data: { turn: 1, step: 0, chunk: { type: 'text-delta', index: 0, text: 'hi' } },
    });
    emitEvent(child.stdout, 'sx', {
      type: 'tool/call', seq: 3, time: 1,
      data: { turn: 1, step: 0, callId: 'c1', name: 'bash', arguments: '{"cmd":"ls"}' },
    });
    emitEvent(child.stdout, 'sx', {
      type: 'tool/result', seq: 4, time: 1,
      data: {
        turn: 1, step: 0,
        message: {
          content: [{ type: 'tool-result', toolCallId: 'c1', content: [{ type: 'text', text: 'ok' }] }],
          source: { kind: 'tool', callId: 'c1' },
        },
      },
    });
    emitEvent(child.stdout, 'sx', { type: 'turn/end', seq: 5, time: 1, data: { turn: 1, reason: 'completed' } });
    await done;

    expect(events.some((e) => e.type === 'message' && e.payload.chunk === 'hi')).toBe(true);
    const call = events.find((e) => e.type === 'tool_call');
    expect(call && call.type === 'tool_call' && call.payload).toMatchObject({
      toolUseId: 'c1', name: 'bash', input: { cmd: 'ls' },
    });
    const result = events.find((e) => e.type === 'tool_result');
    expect(result && result.type === 'tool_result' && result.payload).toMatchObject({
      toolUseId: 'c1', content: 'ok',
    });
  });

  it('sends initialize before the first prompt, carrying cwd and model', async () => {
    const { proc: child, promptPromise } = scriptedChild();
    const writes: string[] = [];
    child.stdin.on('data', (d: Buffer) => writes.push(d.toString()));
    const adapter = new DeepSeekAdapter({ spawnFn: () => child as never });
    await boot(adapter, child);

    const done = adapter.sendPrompt('hello');
    await promptPromise;
    emitEvent(child.stdout, 'sx', { type: 'turn/end', turn: 1 });
    await done;

    const cmds = writes.join('').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
    const initIdx = cmds.findIndex((c) => c.method === 'initialize');
    const promptIdx = cmds.findIndex((c) => c.method === 'session/prompt');
    expect(initIdx).toBeGreaterThanOrEqual(0);
    expect(promptIdx).toBeGreaterThan(initIdx);
    expect(cmds[initIdx].params).toMatchObject({ cwd: '/tmp', model: 'deepseek-chat', provider: 'deepseek-official' });
  });

  it('maps catalogue z.ai/GLM-* ids onto dsh pi-ai provider zai and lowercase models', async () => {
    const { proc: child, promptPromise } = scriptedChild();
    const writes: string[] = [];
    child.stdin.on('data', (d: Buffer) => writes.push(d.toString()));
    const adapter = new DeepSeekAdapter({ spawnFn: () => child as never });
    await adapter.start({ ...CFG, model: 'z.ai/GLM-5.3-Flash' });
    child.emit('spawn');

    const done = adapter.sendPrompt('hello');
    await promptPromise;
    emitEvent(child.stdout, 'sx', { type: 'turn/end', turn: 1 });
    await done;

    const cmds = writes.join('').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
    const init = cmds.find((c) => c.method === 'initialize');
    expect(init?.params).toMatchObject({ cwd: '/tmp', provider: 'zai', model: 'glm-5.3-flash' });
  });

  it('terminates the turn on session.status idle when turn/end is absent', async () => {
    const { proc: child, promptPromise } = scriptedChild();
    const adapter = new DeepSeekAdapter({ spawnFn: () => child as never });
    await boot(adapter, child);

    const done = adapter.sendPrompt('hello');
    await promptPromise;
    emitNotification(child.stdout, 'session.status', { sessionId: 'sx', status: 'running' });
    emitNotification(child.stdout, 'session.status', { sessionId: 'sx', status: 'idle' });
    await done;
  });

  it('a late idle from turn 1 does not end turn 2', async () => {
    const { proc: child, promptPromise, waitForPrompt } = scriptedChild();
    const adapter = new DeepSeekAdapter({ spawnFn: () => child as never });
    await boot(adapter, child);
    const turn1 = adapter.sendPrompt('first');
    await promptPromise;
    emitNotification(child.stdout, 'session.status', { sessionId: 'sx', status: 'running' });
    emitEvent(child.stdout, 'sx', { type: 'turn/end', turn: 1 });
    await turn1;

    let settled = false;
    const turn2 = adapter.sendPrompt('second').then(() => { settled = true; });
    await waitForPrompt();
    emitNotification(child.stdout, 'session.status', { sessionId: 'sx', status: 'idle' });
    await new Promise((r) => setTimeout(r, 30));
    expect(settled).toBe(false);

    emitNotification(child.stdout, 'session.status', { sessionId: 'sx', status: 'running' });
    emitNotification(child.stdout, 'session.status', { sessionId: 'sx', status: 'idle' });
    await turn2;
  });

  it('ignores session.event frames for a foreign sessionId', async () => {
    const { proc: child, promptPromise } = scriptedChild();
    const adapter = new DeepSeekAdapter({ spawnFn: () => child as never });
    const events: NormalisedEvent[] = [];
    adapter.streamEvents().on('event', (e) => events.push(e));
    await boot(adapter, child);

    const done = adapter.sendPrompt('hello');
    await promptPromise;
    emitEvent(child.stdout, 'other-session', { type: 'turn/start', turn: 1 });
    emitEvent(child.stdout, 'other-session', { type: 'assistant/chunk', chunk: { type: 'text-delta', index: 0, text: 'nope' } });
    emitEvent(child.stdout, 'sx', { type: 'turn/end', turn: 1 });
    await done;

    expect(events.filter((e) => e.type === 'message')).toHaveLength(0);
    expect(events.filter((e) => e.type === 'status' && e.payload.status === 'running')).toHaveLength(0);
  });

  it('does not hang when the child exits mid-turn', async () => {
    const { proc: child, promptPromise } = scriptedChild();
    const adapter = new DeepSeekAdapter({ spawnFn: () => child as never });
    let ended = false;
    adapter.streamEvents().on('end', () => { ended = true; });
    await boot(adapter, child);

    const done = adapter.sendPrompt('hello');
    await promptPromise;
    child.emit('close', 1);
    await done;
    expect(ended).toBe(true);
  });

  it('suppresses terminal status:done when an error partial fires during the turn', async () => {
    const { proc: child, promptPromise } = scriptedChild();
    const adapter = new DeepSeekAdapter({ spawnFn: () => child as never });
    const events: NormalisedEvent[] = [];
    adapter.streamEvents().on('event', (e) => events.push(e));
    await boot(adapter, child);

    const done = adapter.sendPrompt('hello');
    await promptPromise;
    emitEvent(child.stdout, 'sx', { type: 'error', message: 'boom' });
    emitEvent(child.stdout, 'sx', { type: 'turn/end', turn: 1 });
    await done;

    const statuses = events.filter((e) => e.type === 'status').map((e) => e.type === 'status' ? e.payload.status : '');
    expect(statuses).toContain('error');
    expect(statuses[statuses.length - 1]).not.toBe('done');
  });

  it('stop() sends shutdown and emits idle', async () => {
    const { proc: child } = scriptedChild();
    const writes: string[] = [];
    child.stdin.on('data', (d: Buffer) => writes.push(d.toString()));
    const adapter = new DeepSeekAdapter({ spawnFn: () => child as never });
    const statuses: string[] = [];
    adapter.streamEvents().on('event', (e) => { if (e.type === 'status') statuses.push(e.payload.status); });
    let ended = false;
    adapter.streamEvents().on('end', () => { ended = true; });
    await boot(adapter, child);
    await adapter.stop();
    expect(writes.join('')).toContain('"method":"shutdown"');
    expect(statuses).toContain('idle');
    expect(ended).toBe(true);
  });

  it('sendPrompt before start() rejects with the guard message', async () => {
    const adapter = new DeepSeekAdapter({ spawnFn: () => scriptedChild().proc as never });
    await expect(adapter.sendPrompt('hello')).rejects.toThrow(/before start\(\)/);
  });

  it('forwards base64 attachments as image content blocks', async () => {
    const { proc: child, promptPromise } = scriptedChild();
    const adapter = new DeepSeekAdapter({ spawnFn: () => child as never });
    await boot(adapter, child);

    const done = adapter.sendPrompt('see this', [{ mediaType: 'image/png', base64: 'abc123' }]);
    const prompt = await promptPromise;
    emitEvent(child.stdout, 'sx', { type: 'turn/end', turn: 1 });
    await done;

    const blocks = (prompt.params as { contentBlocks: unknown[] }).contentBlocks;
    expect(blocks[1]).toEqual({ type: 'image', data: 'abc123', mimeType: 'image/png' });
  });

  it('does not settle turn 2 on stale _turnEnded after turn 1 receives both turn/end and idle', async () => {
    const { proc: child, promptPromise, ackPrompt, waitForPrompt } = scriptedChild({ holdPrompt: true });
    const adapter = new DeepSeekAdapter({ spawnFn: () => child as never });
    const events: NormalisedEvent[] = [];
    adapter.streamEvents().on('event', (e) => events.push(e));
    await boot(adapter, child);

    const turn1 = adapter.sendPrompt('first');
    await promptPromise;
    emitEvent(child.stdout, 'sx', { type: 'turn/end', turn: 1 });
    emitNotification(child.stdout, 'session.status', { sessionId: 'sx', status: 'idle' });
    ackPrompt();
    await turn1;

    let turn2Settled = false;
    const turn2 = adapter.sendPrompt('second').then(() => { turn2Settled = true; });
    await waitForPrompt();
    ackPrompt();

    const premature = await Promise.race([
      turn2.then(() => 'settled' as const),
      new Promise<'waiting'>((r) => setTimeout(() => r('waiting'), 50)),
    ]);
    expect(premature).toBe('waiting');
    expect(turn2Settled).toBe(false);
    const doneBeforeTurn2End = events.filter((e) => e.type === 'status' && e.payload.status === 'done');
    expect(doneBeforeTurn2End).toHaveLength(1);

    emitEvent(child.stdout, 'sx', { type: 'turn/end', turn: 2 });
    await turn2;
    expect(turn2Settled).toBe(true);
    const doneAfterTurn2 = events.filter((e) => e.type === 'status' && e.payload.status === 'done');
    expect(doneAfterTurn2).toHaveLength(2);
  });
});

describe('DeepSeekAdapter.isNativeSessionAvailable & deleteNativeSession', () => {
  it('is true while dsh subprocess is open OR when persisted session log exists on disk, and deleteNativeSession removes it', async () => {
    const tmpDsh = join(tmpdir(), `dsh-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    const sessDir = join(tmpDsh, 'sessions', '--tmp--', 'persisted-sid');
    mkdirSync(sessDir, { recursive: true });
    writeFileSync(join(sessDir, 'session.v4.jsonl.zstd'), 'dummy');

    try {
      const { proc: child } = scriptedChild();
      const adapter = new DeepSeekAdapter({ spawnFn: () => child as never, dshHome: tmpDsh });
      expect(await adapter.isNativeSessionAvailable('unknown-sid')).toBe(false);
      expect(await adapter.isNativeSessionAvailable('persisted-sid')).toBe(true);

      await adapter.start(CFG);
      expect(await adapter.isNativeSessionAvailable('unknown-sid')).toBe(true);
      await adapter.stop();
      expect(await adapter.isNativeSessionAvailable('unknown-sid')).toBe(false);
      expect(await adapter.isNativeSessionAvailable('persisted-sid')).toBe(true);

      await adapter.deleteNativeSession('persisted-sid');
      expect(existsSync(sessDir)).toBe(false);
      expect(await adapter.isNativeSessionAvailable('persisted-sid')).toBe(false);
    } finally {
      rmSync(tmpDsh, { recursive: true, force: true });
    }
  });

  it('sends session/resume before session/prompt when started with nativeSessionId', async () => {
    const { proc: child, promptPromise } = scriptedChild();
    const writes: string[] = [];
    child.stdin.on('data', (d: Buffer) => writes.push(d.toString()));
    const adapter = new DeepSeekAdapter({ spawnFn: () => child as never });
    await adapter.start({ ...CFG, nativeSessionId: 'resumed-sid' });
    child.emit('spawn');

    const done = adapter.sendPrompt('continue');
    await promptPromise;
    emitEvent(child.stdout, 'resumed-sid', { type: 'turn/end', turn: 2 });
    await done;

    const cmds = writes.join('').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
    const methods = cmds.map((c) => c.method);
    expect(methods).toEqual(['initialize', 'session/resume', 'session/prompt']);
    const resumeCmd = cmds.find((c) => c.method === 'session/resume');
    expect(resumeCmd?.params).toEqual({ sessionId: 'resumed-sid' });
  });
});

describe('DeepSeekAdapter hold-open follow-up', () => {
  it('does not emit end after the first turn when getNextSteer is set', async () => {
    const { proc: child, promptPromise } = scriptedChild();
    const getNextSteer = () => new Promise<{ text: string } | null>(() => { /* parked */ });
    const adapter = new DeepSeekAdapter({ spawnFn: () => child as never });
    await adapter.start({ ...CFG, getNextSteer });
    child.emit('spawn');

    let ended = false;
    adapter.streamEvents().on('end', () => { ended = true; });

    const first = adapter.sendPrompt('hello');
    await promptPromise;
    emitEvent(child.stdout, 'sx', { type: 'turn/end', turn: 1 });
    await first;
    expect(ended).toBe(false);

    await adapter.stop();
    expect(ended).toBe(true);
  });

  it('delivers consecutive prompts via getNextSteer and emits done for each', async () => {
    const { proc: child, promptPromise, waitForPrompt } = scriptedChild();
    let steerResolver: ((val: { text: string } | null) => void) | null = null;
    const getNextSteer = () => new Promise<{ text: string } | null>((res) => {
      steerResolver = res;
    });

    const adapter = new DeepSeekAdapter({ spawnFn: () => child as never });
    await adapter.start({ ...CFG, getNextSteer });
    child.emit('spawn');

    const statuses: string[] = [];
    adapter.streamEvents().on('event', (e: NormalisedEvent) => {
      if (e.type === 'status' && typeof e.payload.status === 'string') {
        statuses.push(e.payload.status);
      }
    });

    // Turn 1
    const first = adapter.sendPrompt('first prompt');
    const prompt1 = await promptPromise;
    expect((prompt1.params as any).contentBlocks).toEqual([{ type: 'text', text: 'first prompt' }]);
    emitEvent(child.stdout, 'sx', { type: 'turn/end', turn: 1 });
    await first;

    expect(statuses).toContain('done');
    statuses.length = 0;

    // Turn 2 via steer loop
    expect(steerResolver).not.toBeNull();
    const p2 = waitForPrompt();
    steerResolver!({ text: 'second prompt' });
    const prompt2 = await p2;
    expect((prompt2.params as any).contentBlocks).toEqual([{ type: 'text', text: 'second prompt' }]);
    emitEvent(child.stdout, 'sx', { type: 'turn/end', turn: 2 });

    // Wait a tick for turn 2 done to emit
    await new Promise((r) => setTimeout(r, 20));
    expect(statuses).toContain('done');

    await adapter.stop();
  });

  it('emits error and status:error when session/prompt request fails', async () => {
    const { proc: child, promptPromise } = scriptedChild({ holdPrompt: true });
    const adapter = new DeepSeekAdapter({ spawnFn: () => child as never });
    await adapter.start(CFG);
    child.emit('spawn');

    const events: NormalisedEvent[] = [];
    adapter.streamEvents().on('event', (e: NormalisedEvent) => events.push(e));

    const promptRun = adapter.sendPrompt('fail prompt');
    await promptPromise;
    child.stderr.write('Error: fatal crash in dsh\n');
    child.emit('close', 1);

    await promptRun;
    expect(events.some((e) => e.type === 'error' && String(e.payload.message).includes('fatal crash in dsh'))).toBe(true);
    expect(events.some((e) => e.type === 'status' && e.payload.status === 'error')).toBe(true);
    expect(events.some((e) => e.type === 'status' && e.payload.status === 'done')).toBe(false);
  });
});

describe('DeepSeekAdapter commands', () => {
  it('listCommands scans skills directories without throwing', async () => {
    const adapter = new DeepSeekAdapter();
    const cmds = await adapter.listCommands();
    expect(Array.isArray(cmds)).toBe(true);
  });

  it('runCommand sends the formatted slash command to session/prompt', async () => {
    const { proc: child, promptPromise } = scriptedChild();
    const adapter = new DeepSeekAdapter({ spawnFn: () => child as never });
    await adapter.start(CFG);
    child.emit('spawn');

    const done = adapter.runCommand('export', '--json');
    const prompt = await promptPromise;
    expect(prompt.method).toBe('session/prompt');
    const params = prompt.params as Record<string, unknown>;
    expect(params.contentBlocks).toEqual([{ type: 'text', text: '/export --json' }]);
    emitEvent(child.stdout, 'sx', { type: 'turn/end', turn: 1 });
    await done;
  });

  it('forwards prompt options from runCommand to sendPrompt', async () => {
    const { proc: child } = scriptedChild();
    const adapter = new DeepSeekAdapter({ spawnFn: () => child as never });
    await adapter.start(CFG);
    child.emit('spawn');
    const send = vi.spyOn(adapter, 'sendPrompt').mockResolvedValue();
    await adapter.runCommand('export', undefined, { reasoningEffort: 'high' });
    expect(send).toHaveBeenCalledWith('/export', [], undefined, undefined, { reasoningEffort: 'high' });
  });
});

describe('resolveDeepSeekReasoningEffort', () => {
  it('returns low/high/max from options', () => {
    expect(resolveDeepSeekReasoningEffort({ reasoningEffort: 'low' })).toBe('low');
    expect(resolveDeepSeekReasoningEffort({ reasoningEffort: 'high' })).toBe('high');
    expect(resolveDeepSeekReasoningEffort({ reasoningEffort: 'max' })).toBe('max');
    expect(resolveDeepSeekReasoningEffort({ reasoningEffort: 'medium' })).toBeUndefined();
  });

  it('falls back when options omit or use default/invalid effort', () => {
    expect(resolveDeepSeekReasoningEffort(undefined, 'medium')).toBe('medium');
    expect(resolveDeepSeekReasoningEffort({}, 'low')).toBe('low');
    expect(resolveDeepSeekReasoningEffort({ reasoningEffort: 'default' }, 'high')).toBe('high');
    expect(resolveDeepSeekReasoningEffort({ reasoningEffort: 'xhigh' }, 'low')).toBe('low');
    expect(resolveDeepSeekReasoningEffort(null)).toBeUndefined();
  });
});

describe('DeepSeekAdapter prompt options', () => {
  it('respawns dsh and re-initializes when reasoningEffort differs from the live RPC', async () => {
    const children: ReturnType<typeof scriptedChild>[] = [];
    let resolveSecond: (c: ReturnType<typeof scriptedChild>) => void;
    const secondChild = new Promise<ReturnType<typeof scriptedChild>>((resolve) => {
      resolveSecond = resolve;
    });
    const adapter = new DeepSeekAdapter({
      spawnFn: () => {
        const child = scriptedChild();
        children.push(child);
        if (children.length === 2) resolveSecond(child);
        return child.proc as never;
      },
    });

    await adapter.start(CFG);
    children[0].proc.emit('spawn');

    const secondWrites: string[] = [];
    const done = adapter.sendPrompt('hello', [], undefined, undefined, { reasoningEffort: 'high' });
    const child2 = await secondChild;
    child2.proc.stdin.on('data', (d: Buffer) => secondWrites.push(d.toString()));
    child2.proc.emit('spawn');
    const prompt = await child2.promptPromise;
    emitEvent(child2.proc.stdout, 'sx', { type: 'turn/end', turn: 1 });
    await done;

    expect(children).toHaveLength(2);
    expect(prompt.method).toBe('session/prompt');
    const cmds = secondWrites.join('').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
    const init = cmds.find((c) => c.method === 'initialize');
    expect(init?.params).toMatchObject({
      cwd: '/tmp',
      model: 'deepseek-chat',
      provider: 'deepseek-official',
      reasoningEffort: 'high',
    });
  });

  it('respawns dsh, re-initializes with the new model, and resumes the same session', async () => {
    const children: ReturnType<typeof scriptedChild>[] = [];
    let resolveSecond: (c: ReturnType<typeof scriptedChild>) => void;
    const secondChild = new Promise<ReturnType<typeof scriptedChild>>((resolve) => {
      resolveSecond = resolve;
    });
    const adapter = new DeepSeekAdapter({
      spawnFn: () => {
        const child = scriptedChild();
        children.push(child);
        if (children.length === 2) resolveSecond(child);
        return child.proc as never;
      },
    });

    await adapter.start({ ...CFG, model: 'z.ai/GLM-5.3-Flash' });
    children[0].proc.emit('spawn');
    const first = adapter.sendPrompt('remember blue');
    const prompt1 = await children[0].promptPromise;
    expect(prompt1.method).toBe('session/prompt');
    emitEvent(children[0].proc.stdout, 'sx', { type: 'turn/end', turn: 1 });
    await first;
    expect(adapter.nativeSessionId).toBe('sx');

    const secondWrites: string[] = [];
    const done = adapter.sendPrompt('what colour?', [], 'z.ai/GLM-5.3');
    const child2 = await secondChild;
    child2.proc.stdin.on('data', (d: Buffer) => secondWrites.push(d.toString()));
    child2.proc.emit('spawn');
    const prompt2 = await child2.promptPromise;
    emitEvent(child2.proc.stdout, 'sx', { type: 'turn/end', turn: 2 });
    await done;

    expect(children).toHaveLength(2);
    expect(prompt2.method).toBe('session/prompt');
    expect((prompt2.params as { sessionId?: string }).sessionId).toBe('sx');
    expect(adapter.nativeSessionId).toBe('sx');
    const cmds = secondWrites.join('').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(cmds.map((c) => c.method)).toEqual(['initialize', 'session/resume', 'session/prompt']);
    expect(cmds.find((c) => c.method === 'initialize')?.params).toMatchObject({
      cwd: '/tmp',
      provider: 'zai',
      model: 'glm-5.3',
    });
    expect(cmds.find((c) => c.method === 'session/resume')?.params).toEqual({ sessionId: 'sx' });
  });

  it('does not respawn when the sendPrompt model maps to the same dsh initialize', async () => {
    let spawnCount = 0;
    const { proc: child, promptPromise } = scriptedChild();
    const adapter = new DeepSeekAdapter({
      spawnFn: () => {
        spawnCount++;
        return child as never;
      },
    });
    await adapter.start({ ...CFG, model: 'z.ai/GLM-5.3-Flash' });
    child.emit('spawn');
    const done = adapter.sendPrompt('hello', [], 'z.ai/glm-5.3-flash');
    await promptPromise;
    emitEvent(child.stdout, 'sx', { type: 'turn/end', turn: 1 });
    await done;
    expect(spawnCount).toBe(1);
  });

  it('does not respawn when sendPrompt has no options', async () => {
    let spawnCount = 0;
    const { proc: child, promptPromise } = scriptedChild();
    const adapter = new DeepSeekAdapter({
      spawnFn: () => {
        spawnCount++;
        return child as never;
      },
    });
    await boot(adapter, child);
    const done = adapter.sendPrompt('hello');
    await promptPromise;
    emitEvent(child.stdout, 'sx', { type: 'turn/end', turn: 1 });
    await done;
    expect(spawnCount).toBe(1);
  });

  it('kills dsh and ends the stream when initialize is rejected, so the node reclaims the slot', async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const child = new EventEmitter() as Scripted & { stdin: PassThrough; stdout: PassThrough; stderr: PassThrough; kill: () => void };
    child.stdin = stdin;
    child.stdout = stdout;
    child.stderr = stderr;
    let killed = false;
    child.kill = () => {
      killed = true;
      child.emit('exit', null);
    };
    stdin.on('data', (d: Buffer) => {
      for (const line of d.toString().split('\n')) {
        if (!line.trim()) continue;
        let cmd: Record<string, unknown>;
        try { cmd = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
        if (cmd.method === 'initialize') {
          stdout.write(JSON.stringify({
            jsonrpc: '2.0', id: cmd.id,
            error: { code: -32603, message: 'no adapter registered for provider "zai"' },
          }) + '\n');
        }
      }
    });

    const adapter = new DeepSeekAdapter({ spawnFn: () => child as never });
    const events: NormalisedEvent[] = [];
    adapter.streamEvents().on('event', (e) => events.push(e));
    let ended = false;
    adapter.streamEvents().once('end', () => { ended = true; });
    await boot(adapter, child);

    await expect(adapter.sendPrompt('hello')).rejects.toThrow(/no adapter registered/);
    await vi.waitFor(() => expect(ended).toBe(true));
    expect(killed).toBe(true);
    expect(events.some((e) => e.type === 'status' && e.payload.status === 'error')).toBe(true);
  });

  it('maps subagent.started and subagent.finished notifications to path-A helper events', async () => {
    const { proc: child, promptPromise } = scriptedChild();
    const adapter = new DeepSeekAdapter({ spawnFn: () => child as never });
    const events: NormalisedEvent[] = [];
    adapter.streamEvents().on('event', (e) => events.push(e));
    await boot(adapter, child);

    const done = adapter.sendPrompt('delegate this');
    await promptPromise;
    emitNotification(child.stdout, 'subagent.started', {
      parentSessionId: 'sx',
      childSessionId: 'sub-1',
    });
    // Foreign parentSessionId is ignored
    emitNotification(child.stdout, 'subagent.started', {
      parentSessionId: 'other-session',
      childSessionId: 'sub-foreign',
    });
    emitNotification(child.stdout, 'subagent.finished', {
      provider: 'local',
      agentId: 'sub-1',
      parentSessionId: 'sx',
      childSessionId: 'sub-1',
      status: 'ok',
      stopReason: 'completed',
      lastAssistantMessage: [{ type: 'text', text: 'Subagent finished cleanly.' }],
    });
    emitNotification(child.stdout, 'subagent.started', {
      parentSessionId: 'sx',
      childSessionId: 'sub-2',
    });
    emitNotification(child.stdout, 'subagent.finished', {
      provider: 'local',
      agentId: 'sub-2',
      parentSessionId: 'sx',
      childSessionId: 'sub-2',
      status: 'error',
      stopReason: 'cancelled',
    });
    emitEvent(child.stdout, 'sx', { type: 'turn/end', turn: 1 });
    await done;

    const helpers = events.filter((e) => e.type === 'helper');
    expect(helpers).toHaveLength(4);
    expect(helpers[0].payload).toMatchObject({ taskId: 'sub-1', status: 'running', label: 'subagent' });
    expect(helpers[1].payload).toMatchObject({
      taskId: 'sub-1',
      status: 'completed',
      label: 'local',
      summary: 'Subagent finished cleanly.',
    });
    expect(helpers[1].payload.startedAt).toBe(helpers[0].payload.startedAt);
    expect(helpers[2].payload).toMatchObject({ taskId: 'sub-2', status: 'running' });
    expect(helpers[3].payload).toMatchObject({ taskId: 'sub-2', status: 'stopped', label: 'local' });
  });

  it('auto-generates a --patch file for non-deepseek-official pi-ai providers unless user patch defines it', () => {
    const tmp = join(tmpdir(), `dsh-patch-test-${Date.now()}`);
    try {
      expect(ensurePiAiProviderPatch(tmp, 'deepseek-official')).toBeNull();
      expect(ensurePiAiProviderPatch(tmp, undefined)).toBeNull();
      expect(ensurePiAiProviderPatch(tmp, '../bad')).toBeNull();

      const patchPath = ensurePiAiProviderPatch(tmp, 'zai');
      expect(patchPath).toBe(join(tmp, '.tierwyn-patches', 'pi-ai-zai.yml'));
      expect(existsSync(patchPath!)).toBe(true);

      // If user cordis.patch.yml already configures zai, do not generate a patch
      const sdkDir = join(tmp, 'profiles', 'sdk');
      mkdirSync(sdkDir, { recursive: true });
      writeFileSync(join(sdkDir, 'cordis.patch.yml'), '- id: llm-pi-ai\n  config:\n    providers:\n      zai:\n        baseURL: https://custom.example\n');
      expect(ensurePiAiProviderPatch(tmp, 'zai')).toBeNull();
      // Other providers still get auto-patched
      expect(ensurePiAiProviderPatch(tmp, 'openrouter')).toBe(join(tmp, '.tierwyn-patches', 'pi-ai-openrouter.yml'));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('builds a dsh-mcp-client --patch YAML for stdio and http servers with secret env indirection', () => {
    const { yaml, env } = toDeepSeekMcpPatch([
      {
        id: 'github',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-github'],
        env: { GITHUB_TOKEN: 'ghp_secret123', MODE: 'ro' },
        secretEnvKeys: ['GITHUB_TOKEN'],
        headers: {},
        secretHeaderKeys: [],
      },
      {
        id: 'docs',
        transport: 'http',
        args: [],
        url: 'https://mcp.example.com/mcp',
        env: {},
        secretEnvKeys: [],
        headers: { Authorization: 'Bearer tok_999', 'X-App': 'tierwyn' },
        secretHeaderKeys: ['Authorization'],
      },
      {
        id: 'legacy-sse',
        transport: 'sse',
        args: [],
        url: 'https://sse.example.com',
        env: {},
        secretEnvKeys: [],
        headers: {},
        secretHeaderKeys: [],
      },
    ]);

    expect(yaml).toContain("name: '@deepseek-ai/dsh-mcp-client'");
    expect(yaml).toContain('transport: stdio');
    expect(yaml).toContain('transport: streamable-http');
    expect(yaml).not.toContain('ghp_secret123');
    expect(yaml).not.toContain('tok_999');
    expect(yaml).not.toContain('legacy-sse');
    expect(yaml).toContain('!!js process.env.TIERWYN_MCPV_0');
    expect(yaml).toContain('!!js process.env.TIERWYN_MCPV_1');
    expect(env).toEqual({
      TIERWYN_MCPV_0: 'ghp_secret123',
      TIERWYN_MCPV_1: 'Bearer tok_999',
    });
  });
});

describe('DeepSeekAdapter live steer plugin', () => {
  it('ships an import-free ESM plugin and --patch YAML inside the adapter tree', () => {
    expect(existsSync(STEER_JS)).toBe(true);
    expect(existsSync(STEER_PATCH)).toBe(true);
    const js = readFileSync(STEER_JS, 'utf8');
    // Import-free means no module imports — the plan-mode definitionId is a
    // string literal borrowed to pass dsh's SDK command allowlist, not an import.
    expect(js).not.toMatch(/import\s+[^;]*@deepseek-ai\//);
    expect(js).not.toMatch(/require\([^)]*@deepseek-ai/);
    expect(js).toMatch(/export\s+(async\s+)?function\s+apply|export\s+const\s+apply|export\s+default/);
    const yml = readFileSync(STEER_PATCH, 'utf8');
    expect(yml).toMatch(/insert:/);
    expect(yml).toMatch(/name:\s*['"]?\.\/index\.js['"]?/);
  });

  it('passes an absolute --patch path to the in-tree plugin when spawning dsh', async () => {
    const { proc: child, promptPromise } = scriptedChild();
    const calls: Array<{ cmd: string; args: string[] }> = [];
    const adapter = new DeepSeekAdapter({
      spawnFn: ((cmd: string, args: string[]) => {
        calls.push({ cmd, args });
        return child as never;
      }) as never,
    });
    await boot(adapter, child);
    const done = adapter.sendPrompt('hello');
    await promptPromise;
    emitEvent(child.stdout, 'sx', { type: 'turn/end', turn: 1 });
    await done;

    const dsh = calls.find((c) => c.args.includes('--profile'));
    expect(dsh).toBeDefined();
    const patchIdx = dsh!.args.indexOf('--patch');
    expect(patchIdx).toBeGreaterThanOrEqual(0);
    const patchArg = dsh!.args[patchIdx + 1];
    expect(patchArg).toBe(STEER_PATCH);
    expect(patchArg?.startsWith('/')).toBe(true);
  });

  it('omits the steer --patch when DEEPSEEK_STEER is 0', async () => {
    const prev = process.env.DEEPSEEK_STEER;
    process.env.DEEPSEEK_STEER = '0';
    try {
      const { proc: child, promptPromise } = scriptedChild();
      const calls: Array<{ cmd: string; args: string[] }> = [];
      const adapter = new DeepSeekAdapter({
        spawnFn: ((cmd: string, args: string[]) => {
          calls.push({ cmd, args });
          return child as never;
        }) as never,
      });
      await boot(adapter, child);
      const done = adapter.sendPrompt('hello');
      await promptPromise;
      emitEvent(child.stdout, 'sx', { type: 'turn/end', turn: 1 });
      await done;

      const dsh = calls.find((c) => c.args.includes('--profile'));
      expect(dsh!.args).not.toContain(STEER_PATCH);
    } finally {
      if (prev === undefined) delete process.env.DEEPSEEK_STEER;
      else process.env.DEEPSEEK_STEER = prev;
    }
  });

  it('sends session/query /steer during a running turn before turn/end', async () => {
    const { proc: child, promptPromise, waitForQuery } = scriptedChild();
    let steerResolver: ((val: { text: string } | null) => void) | null = null;
    const getNextSteer = () => new Promise<{ text: string } | null>((res) => {
      steerResolver = res;
    });
    const adapter = new DeepSeekAdapter({ spawnFn: () => child as never });
    await adapter.start({ ...CFG, getNextSteer });
    child.emit('spawn');

    let sendDone = false;
    const first = adapter.sendPrompt('hello').then(() => { sendDone = true; });
    await promptPromise;
    expect(steerResolver).not.toBeNull();
    expect(sendDone).toBe(false);

    const queryP = waitForQuery();
    steerResolver!({ text: 'course-correct' });
    const query = await queryP;
    expect(sendDone).toBe(false);
    expect(query.method).toBe('session/query');
    const params = query.params as { sessionId: string; contentBlocks: Array<{ type: string; text?: string }> };
    expect(params.sessionId).toBe('sx');
    expect(params.contentBlocks[0]).toEqual({ type: 'text', text: '/steer course-correct' });

    emitEvent(child.stdout, 'sx', { type: 'turn/end', turn: 1 });
    await first;
    expect(sendDone).toBe(true);
  });

  it.each([
    ['getNextSteer', false],
    ['steer()', true],
  ])('holds an early /steer (%s) until dsh has accepted the prompt', async (_name, direct) => {
    // An idle dsh opens a separate turn for a steer, whose turn/end would settle ours early.
    const { proc: child, promptPromise, ackPrompt, waitForQuery } = scriptedChild({ holdPrompt: true });
    let steerResolver: ((val: { text: string } | null) => void) | null = null;
    const getNextSteer = () => new Promise<{ text: string } | null>((res) => { steerResolver = res; });
    const adapter = new DeepSeekAdapter({ spawnFn: () => child as never });
    await adapter.start({ ...CFG, getNextSteer });
    child.emit('spawn');

    const first = adapter.sendPrompt('hello');
    await promptPromise;
    let queried = false;
    const queryP = waitForQuery().then((q) => { queried = true; return q; });
    if (direct) void adapter.steer('early');
    else steerResolver!({ text: 'early' });
    await new Promise((r) => setTimeout(r, 20));
    expect(queried).toBe(false);

    ackPrompt();
    const query = await queryP;
    expect((query.params as { contentBlocks: unknown[] }).contentBlocks[0]).toEqual({ type: 'text', text: '/steer early' });
    emitEvent(child.stdout, 'sx', { type: 'turn/end', turn: 1 });
    await first;
  });

  it('keeps idle follow-ups on session/prompt after the turn drains', async () => {
    const { proc: child, promptPromise, waitForPrompt } = scriptedChild();
    let steerResolver: ((val: { text: string } | null) => void) | null = null;
    const getNextSteer = () => new Promise<{ text: string } | null>((res) => {
      steerResolver = res;
    });
    const adapter = new DeepSeekAdapter({ spawnFn: () => child as never });
    await adapter.start({ ...CFG, getNextSteer });
    child.emit('spawn');

    const first = adapter.sendPrompt('first prompt');
    const prompt1 = await promptPromise;
    expect(prompt1.method).toBe('session/prompt');
    emitEvent(child.stdout, 'sx', { type: 'turn/end', turn: 1 });
    await first;

    const p2 = waitForPrompt();
    steerResolver!({ text: 'second prompt' });
    const prompt2 = await p2;
    expect(prompt2.method).toBe('session/prompt');
    expect((prompt2.params as { contentBlocks: unknown }).contentBlocks).toEqual(
      [{ type: 'text', text: 'second prompt' }],
    );
    emitEvent(child.stdout, 'sx', { type: 'turn/end', turn: 2 });
    await adapter.stop();
  });

  it('still resumes with session/resume then session/prompt (steer patch does not skip resume)', async () => {
    const { proc: child, promptPromise } = scriptedChild();
    const writes: string[] = [];
    child.stdin.on('data', (d: Buffer) => writes.push(d.toString()));
    const adapter = new DeepSeekAdapter({ spawnFn: () => child as never });
    await adapter.start({ ...CFG, nativeSessionId: 'resumed-sid' });
    child.emit('spawn');

    const done = adapter.sendPrompt('continue');
    await promptPromise;
    emitEvent(child.stdout, 'resumed-sid', { type: 'turn/end', turn: 2 });
    await done;

    const cmds = writes.join('').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(cmds.map((c) => c.method)).toEqual(['initialize', 'session/resume', 'session/prompt']);
  });
});

describe('DeepSeekAdapter textOnly', () => {
  /** dsh prints the merged config; echoing the voice patch back is enough for the check. */
  const good = (patch: string) => patch;
  const VOICE_CFG = { ...CFG, textOnly: true, textOnlySystemPrompt: 'Be brief.', nativeSessionId: 'old-session' };

  function voice(dump: (patch: string) => string) {
    const rpc = scriptedChild();
    const calls: Array<{ args: string[]; env: NodeJS.ProcessEnv }> = [];
    const adapter = new DeepSeekAdapter({
      spawnFn: ((_c: string, args: string[], o: { env: NodeJS.ProcessEnv }) => {
        calls.push({ args, env: o.env });
        if (!args.includes('--dump-config')) return rpc.proc;
        const d = scriptedChild().proc;
        const patch = readFileSync(args[args.lastIndexOf('--patch') + 1]!, 'utf8');
        setImmediate(() => { d.stdout.write(dump(patch)); setImmediate(() => d.emit('close', 0)); });
        return d;
      }) as never,
    });
    const patch = () => calls[0]!.args[calls[0]!.args.lastIndexOf('--patch') + 1]!;
    return { adapter, calls, rpc, patch };
  }

  it('refuses to start when dsh does not show the empty tool list', async () => {
    const v = voice((p) => p.replace('allow: []', 'allow: [bash]'));
    await expect(v.adapter.start(VOICE_CFG)).rejects.toThrow('could not be locked down');
    expect(v.calls).toHaveLength(1);
    expect(existsSync(dirname(v.patch()))).toBe(false);
  });

  it('starts read-only with the voice patch last, never resumes, and cleans up on stop', async () => {
    const v = voice(good);
    await v.adapter.start(VOICE_CFG);
    v.rpc.proc.emit('spawn');
    expect(v.calls).toHaveLength(2);
    const { args, env } = v.calls[1]!;
    expect(env.DSH_PERMISSION_MODE).toBe('read-only');
    expect(args[args.length - 1]).toBe(v.patch());
    expect(v.calls[0]!.args.slice(0, -1)).toEqual(args);
    expect(readFileSync(v.patch(), 'utf8')).toContain('personaPrefix: "Be brief."');
    expect(v.adapter.nativeSessionId).toBe('sx');
    await v.adapter.stop();
    expect(existsSync(dirname(v.patch()))).toBe(false);
  });

  it('oneShot returns the final answer from a locked-down session and cleans up', async () => {
    const v = voice(good);
    const result = v.adapter.oneShot('hello', { systemPrompt: 'Use {{x}}', model: 'z.ai/GLM-5.3' });
    await vi.waitFor(() => expect(v.calls).toHaveLength(2));
    expect(readFileSync(v.patch(), 'utf8')).toContain('personaPrefix: "Use { {x}}"');
    v.rpc.proc.emit('spawn');
    const cmd = await v.rpc.promptPromise;
    const sid = (cmd.params as { sessionId: string }).sessionId;
    emitEvent(v.rpc.proc.stdout, sid, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'hi there' }] } } });
    emitEvent(v.rpc.proc.stdout, sid, { type: 'turn/end', turn: 1 });
    expect((await result).text).toBe('hi there');
    expect(existsSync(dirname(v.patch()))).toBe(false);
  });

  it('oneShot rejects when a tool is called, when not locked down, and without a cwd for read_only', async () => {
    const v = voice(good);
    const result = v.adapter.oneShot('hello', { model: 'z.ai/GLM-5.3' });
    const rejected = expect(result).rejects.toThrow('disallowed tool "bash"');
    await vi.waitFor(() => expect(v.calls).toHaveLength(2));
    v.rpc.proc.emit('spawn');
    const cmd = await v.rpc.promptPromise;
    emitEvent(v.rpc.proc.stdout, (cmd.params as { sessionId: string }).sessionId, { type: 'tool/call', data: { callId: 'c', name: 'bash', arguments: '{}' } });
    await rejected;
    const open = voice((p) => p.replace('allow: []', 'allow: [bash]'));
    await expect(open.adapter.oneShot('x')).rejects.toThrow('could not be locked down');
    await expect(open.adapter.oneShot('x', { mode: 'read_only' })).rejects.toThrow('absolute cwd');
  });

  it('interruptTurn sends /cancel for the running turn', async () => {
    const v = voice(good);
    await v.adapter.start(VOICE_CFG);
    v.rpc.proc.emit('spawn');
    const done = v.adapter.sendPrompt('hello');
    await v.rpc.promptPromise;
    v.adapter.interruptTurn!();
    const q = await v.rpc.waitForQuery();
    expect(q.params).toMatchObject({ sessionId: 'sx', contentBlocks: [{ type: 'text', text: '/cancel' }] });
    emitEvent(v.rpc.proc.stdout, 'sx', { type: 'turn/end', turn: 1 });
    await done;
    await v.adapter.stop();
  });

  it('leaves a normal session alone, and MCP secrets reach dsh', async () => {
    const v = voice(good);
    const home = join(tmpdir(), `dsh-mcp-env-${process.pid}`);
    (v.adapter as unknown as { _dshHome: string })._dshHome = home;
    try {
      await v.adapter.start({
        ...CFG,
        mcpServers: [{ id: 'g', name: 'g', transport: 'stdio', command: 'x', args: [], env: { TOKEN: 'secret-123' }, headers: {}, secretEnvKeys: ['TOKEN'], secretHeaderKeys: [] }] as never,
      });
      v.rpc.proc.emit('spawn');
      expect(v.calls).toHaveLength(1);
      expect(v.calls[0]!.env.DSH_PERMISSION_MODE).toBe(process.env.DSH_PERMISSION_MODE);
      expect(v.adapter.interruptTurn).toBeUndefined();
      expect(Object.values(v.calls[0]!.env)).toContain('secret-123');
      await v.adapter.stop();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('isolated mode puts lockdown patch last, writes MCP/provider patches to temp dir, and removes it on stop', async () => {
    const calls: Array<{ args: string[]; cwd?: string }> = [];
    const rpc = scriptedChild();
    const spawnFn = (_cmd: string, args: string[], opts: { cwd?: string }) => {
      calls.push({ args, cwd: opts.cwd });
      if (args.includes('--dump-config')) {
        const proc = new EventEmitter() as Scripted;
        proc.stdin = new PassThrough();
        proc.stdout = new PassThrough();
        proc.stderr = new PassThrough();
        proc.kill = () => {};
        const dump = lockedDump(true);
        queueMicrotask(() => {
          proc.stdout.write(dump);
          proc.stdout.end();
          proc.emit('close', 0);
        });
        return proc as never;
      }
      return rpc.proc as never;
    };

    const adapter = new DeepSeekAdapter({ spawnFn, dshHome: join(tmpdir(), `dsh-iso-home-${process.pid}`), isolated: true });
    await adapter.start({
      sessionId: 'iso-1',
      conversationId: 'c-iso',
      cwd: '/tmp',
      model: 'zai/glm-5.3',
      superLockdown: true,
      mcpServers: [{ id: 'm1', name: 'm1', transport: 'stdio', command: 'echo', args: [], env: {}, headers: {}, secretEnvKeys: [], secretHeaderKeys: [] }] as never,
    });
    rpc.proc.emit('spawn');
    const dir = (adapter as unknown as { _assistantDir: string })._assistantDir;
    expect(dir).toBeTruthy();
    expect(existsSync(dir)).toBe(true);

    // Dump call + RPC call
    expect(calls).toHaveLength(2);
    const rpcArgs = calls[1]!.args;
    const patches = rpcArgs.reduce<string[]>((acc, a, i) => (a === '--patch' ? [...acc, rpcArgs[i + 1]!] : acc), []);
    expect(patches.at(-1)).toBe(join(dir, 'assistant.yml'));
    expect(patches.some((p) => p === join(dir, 'pi-ai-zai.yml'))).toBe(true);
    expect(patches.some((p) => p === join(dir, 'mcp-iso-1.yml'))).toBe(true);

    await adapter.stop();
    expect(existsSync(dir)).toBe(false);
  });

  it('isolated mode refuses to start and sends no prompt when lockdown check fails', async () => {
    const calls: Array<{ args: string[] }> = [];
    const spawnFn = (_cmd: string, args: string[]) => {
      calls.push({ args });
      const proc = new EventEmitter() as Scripted;
      proc.stdin = new PassThrough();
      proc.stdout = new PassThrough();
      proc.stderr = new PassThrough();
      proc.kill = () => {};
      queueMicrotask(() => {
        proc.stdout.write('- id: tool-web\n  config: {}\n');
        proc.stdout.end();
        proc.emit('close', 0);
      });
      return proc as never;
    };

    const adapter = new DeepSeekAdapter({ spawnFn, dshHome: join(tmpdir(), `dsh-iso-fail-${process.pid}`), isolated: true });
    await expect(adapter.start({
      sessionId: 'iso-fail',
      conversationId: 'c-iso-fail',
      cwd: '/tmp',
      model: 'deepseek-official/deepseek-chat',
      superLockdown: true,
    })).rejects.toThrow(/could not be locked down/);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.args).toContain('--dump-config');
    expect((adapter as unknown as { _assistantDir: string | null })._assistantDir).toBeNull();
  });

  it('isolated mode never spawns dsh when stop() runs during the config check', async () => {
    const calls: string[][] = [];
    const dump = new EventEmitter() as Scripted;
    dump.stdin = new PassThrough();
    dump.stdout = new PassThrough();
    dump.stderr = new PassThrough();
    dump.kill = () => {};
    let dumpSpawned!: () => void;
    const spawned = new Promise<void>((r) => { dumpSpawned = r; });
    const spawnFn = (_cmd: string, args: string[]) => {
      calls.push(args);
      dumpSpawned();
      return dump as never;
    };
    const adapter = new DeepSeekAdapter({ spawnFn, dshHome: join(tmpdir(), `dsh-iso-stop-${process.pid}`), isolated: true });
    const rejected = expect(adapter.start({
      sessionId: 'iso-stop', conversationId: 'c-iso-stop', cwd: '/tmp',
      model: 'deepseek-official/deepseek-chat', superLockdown: true,
    })).rejects.toThrow(/could not be locked down/);
    await spawned;
    await adapter.stop();
    dump.stdout.write(lockedDump(true));
    dump.stdout.end();
    dump.emit('close', 0);
    await rejected;
    expect(calls).toHaveLength(1);
  });

  /** Isolated adapter whose config check passes; each dsh child is handed to the test. */
  function isolatedAdapter(superLockdown: boolean) {
    const calls: string[][] = [];
    const children: ReturnType<typeof scriptedChild>[] = [];
    const adapter = new DeepSeekAdapter({
      dshHome: join(tmpdir(), `dsh-iso-respawn-${process.pid}`),
      isolated: true,
      spawnFn: (_cmd, args) => {
        calls.push(args);
        const child = scriptedChild();
        if (args.includes('--dump-config')) {
          queueMicrotask(() => { child.proc.stdout.end(lockedDump(superLockdown)); child.proc.emit('close', 0); });
        } else {
          children.push(child);
        }
        return child.proc as never;
      },
    });
    const start = (over: object = {}) => adapter.start({
      sessionId: 'iso-r', conversationId: 'c-iso-r', cwd: '/tmp',
      model: 'deepseek-official/deepseek-chat', superLockdown, ...over,
    });
    return { adapter, calls, children, start, dir: () => (adapter as unknown as { _assistantDir: string | null })._assistantDir };
  }

  it('isolated respawn waits for the old dsh to exit and keeps the lockdown patch last', async () => {
    const h = isolatedAdapter(true);
    await h.start();
    const old = h.children[0]!.proc;
    old.kill = vi.fn();
    old.emit('spawn');
    const done = h.adapter.sendPrompt('hello', [], undefined, undefined, { reasoningEffort: 'high' });
    await vi.waitFor(() => expect(old.kill).toHaveBeenCalledWith('SIGTERM'));
    await new Promise((r) => setTimeout(r, 20));
    expect(h.children).toHaveLength(1); // the home is only restaged by the next spawn
    old.emit('close', null);
    await vi.waitFor(() => expect(h.children).toHaveLength(2));
    expect(h.calls.at(-1)!.at(-1)).toBe(join(h.dir()!, 'assistant.yml'));
    const next = h.children[1]!;
    next.proc.emit('spawn');
    await next.promptPromise;
    emitEvent(next.proc.stdout, 'iso-r', { type: 'turn/end', turn: 1 });
    await done;
    await h.adapter.stop();
  });

  it('isolated respawn does not start dsh again when stop() runs during the wait', async () => {
    const h = isolatedAdapter(true);
    await h.start();
    const old = h.children[0]!.proc;
    old.kill = vi.fn();
    old.emit('spawn');
    const rejected = expect(h.adapter.sendPrompt('hello', [], undefined, undefined, { reasoningEffort: 'high' }))
      .rejects.toThrow(/could not be locked down/);
    await vi.waitFor(() => expect(old.kill).toHaveBeenCalled());
    await h.adapter.stop();
    old.emit('close', null);
    await rejected;
    expect(h.children).toHaveLength(1);
  });

  it('isolated mode with Public on starts with the web tools left enabled', async () => {
    const h = isolatedAdapter(false);
    await h.start();
    expect(readFileSync(join(h.dir()!, 'assistant.yml'), 'utf8')).not.toContain('tool-web');
    expect(h.children).toHaveLength(1);
    await h.adapter.stop();
  });

  it('isolated mode removes its temp directory when the MCP patch cannot be written', async () => {
    const h = isolatedAdapter(true);
    const prepare = vi.spyOn(h.adapter as never as { _prepareAssistant(): Promise<void> }, '_prepareAssistant');
    let dir = '';
    prepare.mockImplementation(async () => {
      dir = mkdtempSync(join(tmpdir(), 'dsh-iso-mcp-'));
      mkdirSync(join(dir, 'mcp-iso-r.yml')); // a directory where the file should go
      (h.adapter as unknown as { _assistantDir: string })._assistantDir = dir;
    });
    await expect(h.start({
      mcpServers: [{ id: 'm1', name: 'm1', transport: 'stdio', command: 'echo', args: [], env: {}, headers: {}, secretEnvKeys: [], secretHeaderKeys: [] }],
    })).rejects.toThrow(/EISDIR/);
    expect(existsSync(dir)).toBe(false);
    expect(h.children).toHaveLength(0);
  });
});
