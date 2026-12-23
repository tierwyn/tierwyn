import { describe, it, expect } from 'vitest';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import { mkdtempSync, writeFileSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { NormalisedEvent } from '@tierwyn/shared';
import { PiAdapter, appendPiPromptOptionArgs } from './index.js';

type ScriptedCmdHandler = (
  cmd: Record<string, unknown>,
  helpers: {
    stdout: PassThrough;
    ok: (data?: Record<string, unknown>) => void;
    fail: (error: string) => void;
  },
) => boolean | undefined;

function scriptedChild(onCommand?: ScriptedCmdHandler) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const proc = new EventEmitter() as never as {
    stdin: PassThrough; stdout: PassThrough; stderr: PassThrough; kill: (signal?: string) => void; on: (...a: never[]) => void; emit: (...a: never[]) => boolean;
  };
  (proc as unknown as EventEmitter & { stdin: PassThrough }).stdin = stdin;
  (proc as unknown as EventEmitter & { stdout: PassThrough }).stdout = stdout;
  (proc as unknown as EventEmitter & { stderr: PassThrough }).stderr = stderr;
  (proc as { kill: (signal?: string) => void }).kill = () => proc.emit('close', 0);
  stdin.on('data', (d) => {
    for (const line of d.toString().split('\n')) {
      if (!line.trim()) continue;
      const cmd = JSON.parse(line);
      if (!cmd.id) continue;
      const helpers = {
        stdout,
        ok: (data?: Record<string, unknown>) => {
          stdout.write(JSON.stringify({ type: 'response', id: cmd.id, command: cmd.type, success: true, data: data ?? {} }) + '\n');
        },
        fail: (error: string) => {
          stdout.write(JSON.stringify({ type: 'response', id: cmd.id, command: cmd.type, success: false, error }) + '\n');
        },
      };
      if (onCommand?.(cmd, helpers)) continue;
      if (cmd.type === 'get_state') {
        helpers.ok({ sessionId: 's1', sessionFile: '/sess/s1.jsonl' });
      } else if (cmd.type === 'get_session_stats') {
        helpers.ok({ tokens: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15 }, cost: 0.01, contextUsage: { percent: 12 } });
      } else {
        helpers.ok({});
      }
    }
  });
  return proc as never;
}

async function startPi(adapter: PiAdapter, child: ReturnType<typeof scriptedChild>) {
  await adapter.start({ sessionId: 'sx', conversationId: 'c', cwd: '/tmp', model: 'anthropic/claude-sonnet-4-6' });
  (child as unknown as { stdout: PassThrough }).stdout.write('{"type":"ready"}\n');
  await new Promise((r) => setTimeout(r, 15));
}

describe('PiAdapter', () => {
  it('streams a prompt end to end and emits done with usage', async () => {
    const child = scriptedChild();
    const adapter = new PiAdapter({ spawnFn: () => child });
    const events: NormalisedEvent[] = [];
    adapter.streamEvents().on('event', (e) => events.push(e));

    await adapter.start({ sessionId: 'sx', conversationId: 'c', cwd: '/tmp', model: 'anthropic/claude-sonnet-4-6' });
    (child as unknown as { stdout: PassThrough }).stdout.write('{"type":"ready"}\n');

    let ended = false;
    adapter.streamEvents().once('end', () => { ended = true; });
    const done = adapter.sendPrompt('hello');
    const out = (child as unknown as { stdout: PassThrough }).stdout;
    out.write('{"type":"agent_start"}\n');
    out.write(JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'hi' } }) + '\n');
    out.write(JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'done', reason: 'stop' } }) + '\n');
    out.write(JSON.stringify({ type: 'agent_end', messages: [] }) + '\n');
    await done;

    const types = events.map((e) => e.type);
    expect(types).toContain('status'); // running
    expect(types).toContain('message');
    const last = [...events].reverse().find((e) => e.type === 'status');
    expect(last && last.type === 'status' && last.payload.status).toBe('done');
    expect(last && last.type === 'status' && last.payload.inputTokens).toBe(10);
    expect(adapter.nativeSessionId).toBe('/sess/s1.jsonl');

    const statuses = events.filter((e) => e.type === 'status').map((e) => e.type === 'status' ? e.payload.status : '');
    expect(statuses[0]).toBe('running');
    expect(statuses[statuses.length - 1]).toBe('done');
    expect(ended).toBe(true);
  });

  it('steer() sends a mid-turn steer prompt command over the live rpc', async () => {
    const child = scriptedChild();
    const writes: string[] = [];
    (child as unknown as { stdin: PassThrough }).stdin.on('data', (d: Buffer) => writes.push(d.toString()));
    const adapter = new PiAdapter({ spawnFn: () => child });
    await adapter.start({ sessionId: 'sx', conversationId: 'c', cwd: '/tmp', model: 'zai/glm-4.5-air' });
    (child as unknown as { stdout: PassThrough }).stdout.write('{"type":"ready"}\n');

    const done = adapter.sendPrompt('hello');
    (child as unknown as { stdout: PassThrough }).stdout.write('{"type":"agent_start"}\n');

    await adapter.steer('follow-up text');

    const cmds = writes
      .join('')
      .split('\n')
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    const steerCmd = cmds.find((c) => c.type === 'prompt' && c.message === 'follow-up text');
    expect(steerCmd).toBeTruthy();
    expect(steerCmd?.streamingBehavior).toBe('steer');

    (child as unknown as { stdout: PassThrough }).stdout.write(JSON.stringify({ type: 'agent_end', messages: [] }) + '\n');
    await done;
  });

  it('stop() writes an abort command and emits status idle', async () => {
    const child = scriptedChild();
    const writes: string[] = [];
    (child as unknown as { stdin: PassThrough }).stdin.on('data', (d) => writes.push(d.toString()));
    const adapter = new PiAdapter({ spawnFn: () => child });
    const statuses: string[] = [];
    adapter.streamEvents().on('event', (e) => { if (e.type === 'status') statuses.push(e.payload.status); });
    await adapter.start({ sessionId: 'sx', conversationId: 'c', cwd: '/tmp', model: 'anthropic/claude-sonnet-4-6' });
    (child as unknown as { stdout: PassThrough }).stdout.write('{"type":"ready"}\n');
    await adapter.stop();
    expect(writes.join('')).toContain('"type":"abort"');
    expect(statuses).toContain('idle');
  });

  it('interruptTurn soft-aborts without emitting end or killing the process', async () => {
    const child = scriptedChild();
    const writes: string[] = [];
    (child as unknown as { stdin: PassThrough }).stdin.on('data', (d) => writes.push(d.toString()));
    const adapter = new PiAdapter({ spawnFn: () => child });
    let ended = false;
    adapter.streamEvents().on('end', () => { ended = true; });
    await adapter.start({ sessionId: 'sx', conversationId: 'c', cwd: '/tmp', model: 'anthropic/claude-sonnet-4-6' });
    (child as unknown as { stdout: PassThrough }).stdout.write('{"type":"ready"}\n');
    await new Promise((r) => setTimeout(r, 20));
    adapter.interruptTurn();
    await new Promise((r) => setTimeout(r, 20));
    expect(writes.join('')).toContain('"type":"abort"');
    expect(ended).toBe(false);
  });

  it('surfaces message_end errors immediately and dedupes pi retries', async () => {
    const child = scriptedChild();
    const adapter = new PiAdapter({ spawnFn: () => child });
    const events: NormalisedEvent[] = [];
    adapter.streamEvents().on('event', (e) => events.push(e));

    // Hook stdin so we can detect when sendPrompt's `prompt` command actually
    // arrives — only then do we drive the agent frames. Without this gate the
    // PassThrough buffer would deliver our frames before sendPrompt has reset
    // _turnErrored/_emittedErrorMessages, defeating the test.
    const stdin = (child as unknown as { stdin: PassThrough }).stdin;
    let promptSeen: () => void = () => {};
    const onPrompt = new Promise<void>((res) => { promptSeen = res; });
    stdin.on('data', (d: Buffer) => {
      for (const line of d.toString().split('\n')) {
        if (!line.trim()) continue;
        try {
          const cmd = JSON.parse(line);
          if (cmd.type === 'prompt') promptSeen();
        } catch { /* ignore */ }
      }
    });

    await adapter.start({ sessionId: 'sx', conversationId: 'c', cwd: '/tmp', model: 'zai/glm-5v-turbo' });
    (child as unknown as { stdout: PassThrough }).stdout.write('{"type":"ready"}\n');

    const done = adapter.sendPrompt('hello');
    // Wait for sendPrompt to actually issue the prompt command — at this point
    // _turnErrored has been reset and we're in the real timing window.
    await onPrompt;
    const out = (child as unknown as { stdout: PassThrough }).stdout;

    // Attempt 1: agent_start → message_end (error) → turn_end (error) → agent_end (retry)
    out.write('{"type":"agent_start"}\n');
    out.write(JSON.stringify({
      type: 'message_end',
      message: { role: 'assistant', stopReason: 'error', errorMessage: '429 not available' },
    }) + '\n');
    out.write(JSON.stringify({
      type: 'turn_end',
      message: { role: 'assistant', stopReason: 'error', errorMessage: '429 not available' },
    }) + '\n');
    out.write(JSON.stringify({ type: 'agent_end', willRetry: true, messages: [] }) + '\n');
    await done;

    // Pi would retry in the background (we don't drive those frames here because
    // sendPrompt has already returned — see index.ts comment about endPromise
    // resolving on the first agent_end). What matters for UX is that:
    //  1. Exactly one error event was surfaced (deduped across message_end + turn_end).
    //  2. status:error fired so the spinner flips immediately.
    //  3. The terminal status is NOT 'done' — _turnErrored gates the emit.
    const errors = events.filter((e) => e.type === 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0].type === 'error' && errors[0].payload.message).toBe('429 not available');

    const statuses = events.filter((e) => e.type === 'status').map((e) => e.type === 'status' ? e.payload.status : '');
    expect(statuses).toContain('error');
    expect(statuses[statuses.length - 1]).not.toBe('done');
  });

  it('/compact sends the RPC command, not a skill prompt', async () => {
    const writes: string[] = [];
    const child = scriptedChild((cmd, { stdout, ok }) => {
      if (cmd.type === 'compact') {
        stdout.write(JSON.stringify({ type: 'compaction_start', reason: 'manual' }) + '\n');
        stdout.write(JSON.stringify({
          type: 'compaction_end', reason: 'manual', aborted: false, willRetry: false,
          result: { summary: 'SECRET', tokensBefore: 100, estimatedTokensAfter: 50 },
        }) + '\n');
        ok({});
        return true;
      }
      return false;
    });
    (child as unknown as { stdin: PassThrough }).stdin.on('data', (d) => writes.push(d.toString()));
    const adapter = new PiAdapter({ spawnFn: () => child });
    const events: NormalisedEvent[] = [];
    adapter.streamEvents().on('event', (e) => events.push(e));
    let endCount = 0;
    adapter.streamEvents().on('end', () => { endCount++; });

    await startPi(adapter, child);
    await adapter.runCommand('compact', 'keep auth');

    const cmds = writes.join('').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
    expect(cmds.some((c) => c.type === 'prompt')).toBe(false);
    const compact = cmds.find((c) => c.type === 'compact');
    expect(compact?.customInstructions).toBe('keep auth');

    expect(events.map((e) => e.type)).toEqual([
      'status', 'compaction', 'compaction', 'status',
    ]);
    expect(events.filter((e) => e.type === 'compaction').map((e) => (e as { payload: { status: string } }).payload.status))
      .toEqual(['started', 'done']);
    expect(endCount).toBe(1);
  });

  it('other commands still go out as skills', async () => {
    const writes: string[] = [];
    const child = scriptedChild();
    (child as unknown as { stdin: PassThrough }).stdin.on('data', (d) => writes.push(d.toString()));
    const adapter = new PiAdapter({ spawnFn: () => child });
    await startPi(adapter, child);
    const done = adapter.runCommand('review', 'x');
    (child as unknown as { stdout: PassThrough }).stdout.write('{"type":"agent_start"}\n');
    (child as unknown as { stdout: PassThrough }).stdout.write(JSON.stringify({ type: 'agent_end', messages: [] }) + '\n');
    await done;
  const prompt = writes.join('').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l)).find((c) => c.type === 'prompt');
    expect(prompt?.message).toBe('/skill:review x');
  });

  it('context percentage comes from the estimate', async () => {
    const child = scriptedChild((cmd, { stdout, ok }) => {
      if (cmd.type === 'compact') {
        stdout.write(JSON.stringify({ type: 'compaction_start', reason: 'manual' }) + '\n');
        stdout.write(JSON.stringify({
          type: 'compaction_end', reason: 'manual', aborted: false, willRetry: false,
          result: { summary: 'x', tokensBefore: 174735, estimatedTokensAfter: 40556 },
        }) + '\n');
        ok({});
        return true;
      }
      if (cmd.type === 'get_session_stats') {
        ok({ contextUsage: { tokens: null, contextWindow: 200000, percent: null } });
        return true;
      }
      return false;
    });
    const adapter = new PiAdapter({ spawnFn: () => child });
    const events: NormalisedEvent[] = [];
    adapter.streamEvents().on('event', (e) => events.push(e));
    await startPi(adapter, child);
    await adapter.runCommand('compact');
    const last = [...events].reverse().find((e) => e.type === 'status' && e.payload.status === 'done');
    expect(last?.type === 'status' && last.payload.contextWindowPct).toBe(20);
  });

  it('context percentage is undefined without an estimate, never 0', async () => {
    const child = scriptedChild((cmd, { stdout, ok }) => {
      if (cmd.type === 'compact') {
        stdout.write(JSON.stringify({ type: 'compaction_start', reason: 'manual' }) + '\n');
        stdout.write(JSON.stringify({
          type: 'compaction_end', reason: 'manual', aborted: false, willRetry: false,
          result: { summary: 'x', tokensBefore: 100, estimatedTokensAfter: undefined },
        }) + '\n');
        ok({});
        return true;
      }
      if (cmd.type === 'get_session_stats') {
        ok({ contextUsage: { tokens: null, contextWindow: 200000, percent: null } });
        return true;
      }
      return false;
    });
    const adapter = new PiAdapter({ spawnFn: () => child });
    const events: NormalisedEvent[] = [];
    adapter.streamEvents().on('event', (e) => events.push(e));
    await startPi(adapter, child);
    await adapter.runCommand('compact');
    const last = [...events].reverse().find((e) => e.type === 'status' && e.payload.status === 'done');
    expect(last?.type === 'status' && last.payload.contextWindowPct).toBeUndefined();
  });

  it('nothing to compact ends cleanly', async () => {
    const child = scriptedChild((cmd, { stdout, fail }) => {
      if (cmd.type === 'compact') {
        stdout.write(JSON.stringify({ type: 'compaction_start', reason: 'manual' }) + '\n');
        stdout.write(JSON.stringify({
          type: 'compaction_end', reason: 'manual', aborted: false, willRetry: false,
          errorMessage: 'Compaction failed: Nothing to compact (session too small)',
        }) + '\n');
        fail('Nothing to compact (session too small)');
        return true;
      }
      return false;
    });
    const adapter = new PiAdapter({ spawnFn: () => child });
    const events: NormalisedEvent[] = [];
    adapter.streamEvents().on('event', (e) => events.push(e));
    await startPi(adapter, child);
    await adapter.runCommand('compact');
    const failed = events.find((e) => e.type === 'compaction' && e.payload.status === 'failed');
    expect(failed?.type === 'compaction' && failed.payload.message).toContain('Nothing to compact');
    expect(events.some((e) => e.type === 'error')).toBe(false);
    expect(events.some((e) => e.type === 'status' && e.payload.status === 'done')).toBe(true);
  });

  it('a message sent during compaction runs afterwards', async () => {
    let steerCalls = 0;
    let releaseSteer: () => void;
    const steerGate = new Promise<void>((r) => { releaseSteer = r; });
    const getNextSteer = async (): Promise<{ text: string } | null> => {
      await steerGate;
      if (steerCalls++ > 0) return null;
      return { text: 'next question' };
    };
    const child = scriptedChild((cmd, { stdout, ok }) => {
      if (cmd.type === 'compact') return true; // defer — test drives the RPC response manually
      if (cmd.type === 'prompt') {
        stdout.write('{"type":"agent_start"}\n');
        stdout.write(JSON.stringify({ type: 'agent_end', messages: [] }) + '\n');
        ok({});
        return true;
      }
      return false;
    });
    const writes: string[] = [];
    (child as unknown as { stdin: PassThrough }).stdin.on('data', (d) => writes.push(d.toString()));
    const adapter = new PiAdapter({ spawnFn: () => child });
    const events: NormalisedEvent[] = [];
    adapter.streamEvents().on('event', (e) => events.push(e));
    let endCount = 0;
    adapter.streamEvents().on('end', () => { endCount++; });

    await adapter.start({
      sessionId: 'sx', conversationId: 'c', cwd: '/tmp', model: 'anthropic/claude-sonnet-4-6',
      getNextSteer,
    });
    (child as unknown as { stdout: PassThrough }).stdout.write('{"type":"ready"}\n');
    await new Promise((r) => setTimeout(r, 15));

    const out = (child as unknown as { stdout: PassThrough }).stdout;
    const done = adapter.runCommand('compact');
    await new Promise((r) => setTimeout(r, 10));
    out.write(JSON.stringify({ type: 'compaction_start', reason: 'manual' }) + '\n');
    releaseSteer!();
    await new Promise((r) => setTimeout(r, 50));
    const cmdsBeforeEnd = writes.join('').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
    expect(cmdsBeforeEnd.some((c) => c.type === 'prompt' && c.message === 'next question')).toBe(false);

    out.write(JSON.stringify({
      type: 'compaction_end', reason: 'manual', aborted: false, willRetry: false,
      result: { summary: 'x', tokensBefore: 1, estimatedTokensAfter: 1 },
    }) + '\n');
    const compactPending = writes.join('').split('\n').find((l) => l.includes('"compact"'));
    const compactId = compactPending ? JSON.parse(compactPending).id : '';
    out.write(JSON.stringify({ type: 'response', id: compactId, command: 'compact', success: true, data: {} }) + '\n');
    await done;
    await new Promise((r) => setTimeout(r, 30));

    const prompts = writes.join('').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l)).filter((c) => c.type === 'prompt');
    expect(prompts).toHaveLength(1);
    expect(prompts[0].message).toBe('next question');
    const compactStartedIdx = events.findIndex((e) => e.type === 'compaction' && e.payload.status === 'started');
    const compactDoneIdx = events.findIndex((e) => e.type === 'compaction' && e.payload.status === 'done');
    const doneStatusIdx = events.findIndex((e) => e.type === 'status' && e.payload.status === 'done');
    expect(compactStartedIdx).toBeGreaterThanOrEqual(0);
    expect(compactDoneIdx).toBeGreaterThan(compactStartedIdx);
    expect(doneStatusIdx).toBeGreaterThan(compactDoneIdx);
    expect(events.filter((e) => e.type === 'status' && e.payload.status === 'done')).toHaveLength(1);
    expect(endCount).toBe(1);
  });

  it('holds steers while manual compaction is open before compaction_start', async () => {
    let steerCalls = 0;
    let releaseSteer: () => void;
    const steerGate = new Promise<void>((r) => { releaseSteer = r; });
    const getNextSteer = async () => {
      await steerGate;
      if (steerCalls++ > 0) return null;
      return { text: 'queued early' };
    };
    const child = scriptedChild((cmd, { stdout, ok }) => {
      if (cmd.type === 'compact') return true;
      if (cmd.type === 'prompt') {
        stdout.write('{"type":"agent_start"}\n');
        stdout.write(JSON.stringify({ type: 'agent_end', messages: [] }) + '\n');
        ok({});
        return true;
      }
      return false;
    });
    const writes: string[] = [];
    (child as unknown as { stdin: PassThrough }).stdin.on('data', (d) => writes.push(d.toString()));
    const adapter = new PiAdapter({ spawnFn: () => child });
    await adapter.start({
      sessionId: 'sx', conversationId: 'c', cwd: '/tmp', model: 'anthropic/claude-sonnet-4-6',
      getNextSteer,
    });
    (child as unknown as { stdout: PassThrough }).stdout.write('{"type":"ready"}\n');
    await new Promise((r) => setTimeout(r, 15));
    const out = (child as unknown as { stdout: PassThrough }).stdout;
    const done = adapter.runCommand('compact');
    await new Promise((r) => setTimeout(r, 10));
    releaseSteer!();
    await new Promise((r) => setTimeout(r, 40));
    expect(writes.join('').includes('queued early')).toBe(false);
    out.write(JSON.stringify({ type: 'compaction_start', reason: 'manual' }) + '\n');
    await new Promise((r) => setTimeout(r, 20));
    expect(writes.join('').includes('queued early')).toBe(false);
    out.write(JSON.stringify({
      type: 'compaction_end', reason: 'manual', aborted: false, willRetry: false,
      result: { summary: 'x', tokensBefore: 1, estimatedTokensAfter: 1 },
    }) + '\n');
    const compactLine = writes.join('').split('\n').find((l) => l.includes('"compact"'));
    const compactId = compactLine ? JSON.parse(compactLine).id : '';
    out.write(JSON.stringify({ type: 'response', id: compactId, command: 'compact', success: true, data: {} }) + '\n');
    await done;
    await new Promise((r) => setTimeout(r, 30));
    const prompts = writes.join('').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l)).filter((c) => c.type === 'prompt');
    expect(prompts.map((p) => p.message)).toEqual(['queued early']);
  });

  it('stop during compaction', async () => {
    const child = scriptedChild((cmd) => cmd.type === 'compact');
    const adapter = new PiAdapter({ spawnFn: () => child });
    const events: NormalisedEvent[] = [];
    adapter.streamEvents().on('event', (e) => events.push(e));
    await startPi(adapter, child);
    const out = (child as unknown as { stdout: PassThrough }).stdout;
    const done = adapter.runCommand('compact');
    await new Promise((r) => setTimeout(r, 10));
    out.write(JSON.stringify({ type: 'compaction_start', reason: 'manual' }) + '\n');
    await adapter.stop();
    (child as unknown as EventEmitter).emit('close', 0);
    await done;
    expect(events.some((e) => e.type === 'compaction' && e.payload.status === 'aborted')).toBe(true);
    expect(events.some((e) => e.type === 'status' && e.payload.status === 'idle')).toBe(true);
    expect(events.some((e) => e.type === 'status' && e.payload.status === 'done')).toBe(false);
    expect(events.some((e) => e.type === 'error')).toBe(false);
  });

  it('pi exits during compaction', async () => {
    const child = scriptedChild((cmd) => cmd.type === 'compact');
    const adapter = new PiAdapter({ spawnFn: () => child });
    const events: NormalisedEvent[] = [];
    adapter.streamEvents().on('event', (e) => events.push(e));
    await startPi(adapter, child);
    const out = (child as unknown as { stdout: PassThrough }).stdout;
    const done = adapter.runCommand('compact');
    await new Promise((r) => setTimeout(r, 10));
    out.write(JSON.stringify({ type: 'compaction_start', reason: 'manual' }) + '\n');
    (child as unknown as EventEmitter).emit('close', 1);
    await expect(done).rejects.toThrow();
    const failed = events.filter((e) => e.type === 'compaction' && e.payload.status === 'failed');
    expect(failed).toHaveLength(1);
    expect(failed[0]?.payload.message).toBe('Compaction failed: pi exited');
  });

  it('waits for automatic compaction before done', async () => {
    const child = scriptedChild((cmd, { stdout, ok }) => {
      if (cmd.type === 'prompt') {
        stdout.write('{"type":"agent_start"}\n');
        stdout.write(JSON.stringify({ type: 'agent_end', messages: [] }) + '\n');
        ok({});
        return true;
      }
      if (cmd.type === 'get_session_stats') {
        stdout.write(JSON.stringify({ type: 'compaction_start', reason: 'threshold' }) + '\n');
        ok({ contextUsage: { percent: 5 } });
        return true;
      }
      return false;
    });
    const adapter = new PiAdapter({ spawnFn: () => child });
    const events: NormalisedEvent[] = [];
    adapter.streamEvents().on('event', (e) => events.push(e));
    let endCount = 0;
    adapter.streamEvents().on('end', () => { endCount++ });
    await startPi(adapter, child);
    const out = (child as unknown as { stdout: PassThrough }).stdout;
    const done = adapter.sendPrompt('hello');
    await new Promise((r) => setTimeout(r, 40));
    expect(events.some((e) => e.type === 'status' && e.payload.status === 'done')).toBe(false);
    expect(endCount).toBe(0);
    out.write(JSON.stringify({
      type: 'compaction_end', reason: 'threshold', aborted: false, willRetry: false,
      result: { summary: 'x', tokensBefore: 10, estimatedTokensAfter: 5 },
    }) + '\n');
    await done;
    const compactionDoneIdx = events.findIndex((e) => e.type === 'compaction' && e.payload.status === 'done');
    const doneStatusIdx = events.findIndex((e) => e.type === 'status' && e.payload.status === 'done');
    expect(compactionDoneIdx).toBeGreaterThanOrEqual(0);
    expect(doneStatusIdx).toBeGreaterThan(compactionDoneIdx);
    expect(endCount).toBe(1);
  });

  it('done carries fresh usage after retry and a follow-up threshold compaction', async () => {
    let statsCalls = 0;
    const child = scriptedChild((cmd, { stdout, ok }) => {
      if (cmd.type === 'prompt') {
        stdout.write('{"type":"agent_start"}\n');
        stdout.write(JSON.stringify({ type: 'agent_end', messages: [] }) + '\n');
        ok({});
        return true;
      }
      if (cmd.type === 'get_session_stats') {
        if (statsCalls === 0) {
          statsCalls++;
          stdout.write(JSON.stringify({ type: 'compaction_start', reason: 'overflow' }) + '\n');
          ok({ contextUsage: { percent: 90, contextWindow: 200000 } });
          return true;
        }
        if (statsCalls === 1) {
          statsCalls++;
          ok({ contextUsage: { percent: 50, contextWindow: 200000 } });
          return true;
        }
        if (statsCalls === 2) {
          statsCalls++;
          stdout.write(JSON.stringify({ type: 'compaction_start', reason: 'threshold' }) + '\n');
          ok({ contextUsage: { percent: 22, contextWindow: 200000 } });
          return true;
        }
        ok({ contextUsage: { percent: 22, contextWindow: 200000 } });
        return true;
      }
      return false;
    });
    const adapter = new PiAdapter({ spawnFn: () => child });
    const events: NormalisedEvent[] = [];
    adapter.streamEvents().on('event', (e) => events.push(e));
    await startPi(adapter, child);
    const out = (child as unknown as { stdout: PassThrough }).stdout;
    const done = adapter.sendPrompt('hello');
    await new Promise((r) => setTimeout(r, 30));
    out.write(JSON.stringify({
      type: 'compaction_end', reason: 'overflow', aborted: false, willRetry: true,
      result: { summary: 'x', tokensBefore: 10, estimatedTokensAfter: 5 },
    }) + '\n');
    await new Promise((r) => setTimeout(r, 5));
    out.write('{"type":"agent_start"}\n');
    out.write(JSON.stringify({ type: 'agent_end', messages: [] }) + '\n');
    await new Promise((r) => setTimeout(r, 20));
    out.write(JSON.stringify({
      type: 'compaction_end', reason: 'threshold', aborted: false, willRetry: false,
      result: { summary: 'y', tokensBefore: 8, estimatedTokensAfter: 4 },
    }) + '\n');
    await done;
    const lastDone = [...events].reverse().find((e) => e.type === 'status' && e.payload.status === 'done');
    expect(lastDone?.type === 'status' && lastDone.payload.contextWindowPct).toBe(22);
    expect(events.some((e) => e.type === 'compaction' && e.payload.status === 'done' && e.payload.reason === 'threshold')).toBe(true);
  });

  it('completes when a stale pre-prompt overflow retry is followed by threshold compaction on the run', async () => {
    let statsCalls = 0;
    const child = scriptedChild((cmd, { stdout, ok }) => {
      if (cmd.type === 'prompt') {
        stdout.write('{"type":"agent_start"}\n');
        stdout.write(JSON.stringify({ type: 'agent_end', messages: [] }) + '\n');
        ok({});
        return true;
      }
      if (cmd.type === 'get_session_stats') {
        if (statsCalls++ === 0) {
          stdout.write(JSON.stringify({ type: 'compaction_start', reason: 'threshold' }) + '\n');
        }
        ok({ contextUsage: { percent: 18, contextWindow: 200000 } });
        return true;
      }
      return false;
    });
    const adapter = new PiAdapter({ spawnFn: () => child });
    const events: NormalisedEvent[] = [];
    adapter.streamEvents().on('event', (e) => events.push(e));
    await startPi(adapter, child);
    const out = (child as unknown as { stdout: PassThrough }).stdout;
    out.write(JSON.stringify({
      type: 'compaction_end', reason: 'overflow', aborted: false, willRetry: true,
      result: { summary: 'stale', tokensBefore: 1, estimatedTokensAfter: 1 },
    }) + '\n');
    const done = adapter.sendPrompt('hello');
    await new Promise((r) => setTimeout(r, 40));
    out.write(JSON.stringify({
      type: 'compaction_end', reason: 'threshold', aborted: false, willRetry: false,
      result: { summary: 'x', tokensBefore: 10, estimatedTokensAfter: 5 },
    }) + '\n');
    await done;
    expect(events.some((e) => e.type === 'compaction' && e.payload.status === 'done' && e.payload.reason === 'threshold')).toBe(true);
    expect(events.some((e) => e.type === 'status' && e.payload.status === 'done')).toBe(true);
  });

  it('settles overflow retry when agent_end arrives in the same chunk as the post-retry stats reply', async () => {
    let statsCalls = 0;
    const child = scriptedChild((cmd, { stdout, ok }) => {
      if (cmd.type === 'prompt') {
        stdout.write('{"type":"agent_start"}\n');
        stdout.write(JSON.stringify({
          type: 'message_end',
          message: { role: 'assistant', stopReason: 'error', errorMessage: 'overflow' },
        }) + '\n');
        stdout.write(JSON.stringify({ type: 'agent_end', messages: [] }) + '\n');
        ok({});
        return true;
      }
      if (cmd.type === 'get_session_stats') {
        if (statsCalls++ === 0) {
          stdout.write(JSON.stringify({ type: 'compaction_start', reason: 'overflow' }) + '\n');
          ok({ contextUsage: { percent: 88 } });
          return true;
        }
        stdout.write(JSON.stringify({ type: 'agent_end', messages: [] }) + '\n');
        ok({ contextUsage: { percent: 40 } });
        return true;
      }
      return false;
    });
    const adapter = new PiAdapter({ spawnFn: () => child });
    const events: NormalisedEvent[] = [];
    adapter.streamEvents().on('event', (e) => events.push(e));
    await startPi(adapter, child);
    const out = (child as unknown as { stdout: PassThrough }).stdout;
    const done = adapter.sendPrompt('hello');
    await new Promise((r) => setTimeout(r, 30));
    out.write(JSON.stringify({
      type: 'compaction_end', reason: 'overflow', aborted: false, willRetry: true,
      result: { summary: 'x', tokensBefore: 10, estimatedTokensAfter: 5 },
    }) + '\n');
    await done;
    const lastDone = [...events].reverse().find((e) => e.type === 'status' && e.payload.status === 'done');
    expect(lastDone?.type === 'status' && lastDone.payload.contextWindowPct).toBe(40);
  });

  it('waits for overflow retry after compaction before finishing when the first run errored', async () => {
    let statsCalls = 0;
    const child = scriptedChild((cmd, { stdout, ok }) => {
      if (cmd.type === 'prompt') {
        stdout.write('{"type":"agent_start"}\n');
        stdout.write(JSON.stringify({
          type: 'message_end',
          message: { role: 'assistant', stopReason: 'error', errorMessage: 'context overflow' },
        }) + '\n');
        stdout.write(JSON.stringify({ type: 'agent_end', messages: [] }) + '\n');
        ok({});
        return true;
      }
      if (cmd.type === 'get_session_stats') {
        if (statsCalls++ === 0) {
          stdout.write(JSON.stringify({ type: 'compaction_start', reason: 'overflow' }) + '\n');
        }
        ok({ contextUsage: { percent: 90 } });
        return true;
      }
      return false;
    });
    const adapter = new PiAdapter({ spawnFn: () => child });
    const events: NormalisedEvent[] = [];
    adapter.streamEvents().on('event', (e) => events.push(e));
    await startPi(adapter, child);
    const out = (child as unknown as { stdout: PassThrough }).stdout;
    const done = adapter.sendPrompt('hello');
    await new Promise((r) => setTimeout(r, 40));
    out.write(JSON.stringify({
      type: 'compaction_end', reason: 'overflow', aborted: false, willRetry: true,
      result: { summary: 'x', tokensBefore: 10, estimatedTokensAfter: 5 },
    }) + '\n');
    await new Promise((r) => setTimeout(r, 10));
    out.write('{"type":"agent_start"}\n');
    out.write(JSON.stringify({ type: 'agent_end', messages: [] }) + '\n');
    await done;
    const statuses = events.filter((e) => e.type === 'status').map((e) => (e as { payload: { status: string } }).payload.status);
    expect(statuses[statuses.length - 1]).toBe('done');
    expect(statuses.lastIndexOf('running')).toBeLessThan(statuses.lastIndexOf('done'));
  });

  it('stop during a pending overflow retry settles wait and emits idle without done', async () => {
    let statsCalls = 0;
    const child = scriptedChild((cmd, { stdout, ok }) => {
      if (cmd.type === 'prompt') {
        stdout.write('{"type":"agent_start"}\n');
        stdout.write(JSON.stringify({
          type: 'message_end',
          message: { role: 'assistant', stopReason: 'error', errorMessage: 'context overflow' },
        }) + '\n');
        stdout.write(JSON.stringify({ type: 'agent_end', messages: [] }) + '\n');
        ok({});
        return true;
      }
      if (cmd.type === 'get_session_stats') {
        if (statsCalls++ === 0) {
          stdout.write(JSON.stringify({ type: 'compaction_start', reason: 'overflow' }) + '\n');
        }
        ok({ contextUsage: { percent: 90 } });
        return true;
      }
      return false;
    });
    const adapter = new PiAdapter({ spawnFn: () => child });
    const events: NormalisedEvent[] = [];
    adapter.streamEvents().on('event', (e) => events.push(e));
    await startPi(adapter, child);
    const out = (child as unknown as { stdout: PassThrough }).stdout;
    const done = adapter.sendPrompt('hello');
    await new Promise((r) => setTimeout(r, 40));
    out.write(JSON.stringify({
      type: 'compaction_end', reason: 'overflow', aborted: false, willRetry: true,
      result: { summary: 'x', tokensBefore: 10, estimatedTokensAfter: 5 },
    }) + '\n');
    await new Promise((r) => setTimeout(r, 10));
    await adapter.stop();
    (child as unknown as EventEmitter).emit('close', 0);
    await done;
    expect(events.some((e) => e.type === 'status' && e.payload.status === 'idle')).toBe(true);
    expect(events.some((e) => e.type === 'status' && e.payload.status === 'done')).toBe(false);
  });

  it('emits done when a held prompt succeeds after an error and compaction', async () => {
    let statsCalls = 0;
    let releaseSteer: () => void;
    const steerGate = new Promise<void>((r) => { releaseSteer = r; });
    let steerCalls = 0;
    const getNextSteer = async () => {
      await steerGate;
      if (steerCalls++ > 0) return null;
      return { text: 'recovery question' };
    };
    const child = scriptedChild((cmd, { stdout, ok }) => {
      if (cmd.type === 'prompt') {
        stdout.write('{"type":"agent_start"}\n');
        if (cmd.message === 'hello') {
          stdout.write(JSON.stringify({
            type: 'message_end',
            message: { role: 'assistant', stopReason: 'error', errorMessage: 'rate limited' },
          }) + '\n');
        }
        stdout.write(JSON.stringify({ type: 'agent_end', messages: [] }) + '\n');
        ok({});
        return true;
      }
      if (cmd.type === 'get_session_stats') {
        if (statsCalls++ === 0) {
          stdout.write(JSON.stringify({ type: 'compaction_start', reason: 'threshold' }) + '\n');
        }
        ok({ contextUsage: { percent: 5 } });
        return true;
      }
      return false;
    });
    const adapter = new PiAdapter({ spawnFn: () => child });
    const events: NormalisedEvent[] = [];
    adapter.streamEvents().on('event', (e) => events.push(e));
    await adapter.start({
      sessionId: 'sx', conversationId: 'c', cwd: '/tmp', model: 'anthropic/claude-sonnet-4-6',
      getNextSteer,
    });
    (child as unknown as { stdout: PassThrough }).stdout.write('{"type":"ready"}\n');
    await new Promise((r) => setTimeout(r, 15));
    const out = (child as unknown as { stdout: PassThrough }).stdout;
    const done = adapter.sendPrompt('hello');
    await new Promise((r) => setTimeout(r, 30));
    releaseSteer!();
    await new Promise((r) => setTimeout(r, 40));
    out.write(JSON.stringify({
      type: 'compaction_end', reason: 'threshold', aborted: false, willRetry: false,
      result: { summary: 'x', tokensBefore: 10, estimatedTokensAfter: 5 },
    }) + '\n');
    await done;
    const statuses = events.filter((e) => e.type === 'status').map((e) => (e as { payload: { status: string } }).payload.status);
    expect(statuses).toContain('error');
    expect(statuses[statuses.length - 1]).toBe('done');
  });

  it('surfaces Message not delivered when Pi rejects a steer prompt', async () => {
    let steerCalls = 0;
    const getNextSteer = async () => {
      if (steerCalls++ > 0) return null;
      return { text: 'mid-turn nudge' };
    };
    const child = scriptedChild((cmd, { fail }) => {
      if (cmd.type === 'prompt' && cmd.streamingBehavior === 'steer') {
        fail('Cannot submit a prompt while compaction is in progress');
        return true;
      }
      return false;
    });
    const adapter = new PiAdapter({ spawnFn: () => child });
    const events: NormalisedEvent[] = [];
    adapter.streamEvents().on('event', (e) => events.push(e));
    await adapter.start({
      sessionId: 'sx', conversationId: 'c', cwd: '/tmp', model: 'anthropic/claude-sonnet-4-6',
      getNextSteer,
    });
    (child as unknown as { stdout: PassThrough }).stdout.write('{"type":"ready"}\n');
    await new Promise((r) => setTimeout(r, 50));
    const err = events.find((e) => e.type === 'error');
    expect(err?.type === 'error' && err.payload.message).toContain('Message not delivered:');
    expect(err?.payload.message).toContain('Cannot submit a prompt while compaction is in progress');
  });

  it('a message sent during automatic compaction runs in the same turn', async () => {
    let steerCalls = 0;
    let releaseSteer: () => void;
    const steerGate = new Promise<void>((r) => { releaseSteer = r; });
    const getNextSteer = async (): Promise<{ text: string } | null> => {
      await steerGate;
      if (steerCalls++ > 0) return null;
      return { text: 'follow up' };
    };
    let statsCalls = 0;
    const child = scriptedChild((cmd, { stdout, ok }) => {
      if (cmd.type === 'prompt') {
        stdout.write('{"type":"agent_start"}\n');
        stdout.write(JSON.stringify({ type: 'agent_end', messages: [] }) + '\n');
        ok({});
        return true;
      }
      if (cmd.type === 'get_session_stats') {
        if (statsCalls++ === 0) {
          stdout.write(JSON.stringify({ type: 'compaction_start', reason: 'threshold' }) + '\n');
        }
        ok({ contextUsage: { percent: 5 } });
        return true;
      }
      return false;
    });
    const writes: string[] = [];
    (child as unknown as { stdin: PassThrough }).stdin.on('data', (d) => writes.push(d.toString()));
    const adapter = new PiAdapter({ spawnFn: () => child });
    await adapter.start({
      sessionId: 'sx', conversationId: 'c', cwd: '/tmp', model: 'anthropic/claude-sonnet-4-6',
      getNextSteer,
    });
    (child as unknown as { stdout: PassThrough }).stdout.write('{"type":"ready"}\n');
    await new Promise((r) => setTimeout(r, 15));
    const out = (child as unknown as { stdout: PassThrough }).stdout;
    const done = adapter.sendPrompt('hello');
    await new Promise((r) => setTimeout(r, 40));
    releaseSteer!();
    await new Promise((r) => setTimeout(r, 80));
    expect(writes.join('').includes('"follow up"')).toBe(false);
    out.write(JSON.stringify({
      type: 'compaction_end', reason: 'threshold', aborted: false, willRetry: false,
      result: { summary: 'x', tokensBefore: 10, estimatedTokensAfter: 5 },
    }) + '\n');
    await done;
    await new Promise((r) => setTimeout(r, 30));
    const prompts = writes.join('').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l)).filter((c) => c.type === 'prompt');
    expect(prompts.map((p) => p.message)).toEqual(['hello', 'follow up']);
  });

  it('stop releases the wait during automatic compaction', async () => {
    const child = scriptedChild((cmd, { stdout, ok }) => {
      if (cmd.type === 'prompt') {
        stdout.write('{"type":"agent_start"}\n');
        stdout.write(JSON.stringify({ type: 'agent_end', messages: [] }) + '\n');
        ok({});
        return true;
      }
      if (cmd.type === 'get_session_stats') {
        stdout.write(JSON.stringify({ type: 'compaction_start', reason: 'threshold' }) + '\n');
        ok({ contextUsage: { percent: 5 } });
        return true;
      }
      return false;
    });
    const adapter = new PiAdapter({ spawnFn: () => child });
    const events: NormalisedEvent[] = [];
    adapter.streamEvents().on('event', (e) => events.push(e));
    await startPi(adapter, child);
    const done = adapter.sendPrompt('hello');
    await new Promise((r) => setTimeout(r, 30));
    await adapter.stop();
    (child as unknown as EventEmitter).emit('close', 0);
    await done;
    expect(events.some((e) => e.type === 'compaction' && e.payload.status === 'aborted')).toBe(true);
    expect(events.some((e) => e.type === 'status' && e.payload.status === 'done')).toBe(false);
  });

  it('pi exit releases the wait during automatic compaction', async () => {
    const child = scriptedChild((cmd, { stdout, ok }) => {
      if (cmd.type === 'prompt') {
        stdout.write('{"type":"agent_start"}\n');
        stdout.write(JSON.stringify({ type: 'agent_end', messages: [] }) + '\n');
        ok({});
        return true;
      }
      if (cmd.type === 'get_session_stats') {
        stdout.write(JSON.stringify({ type: 'compaction_start', reason: 'threshold' }) + '\n');
        ok({ contextUsage: { percent: 5 } });
        return true;
      }
      return false;
    });
    const adapter = new PiAdapter({ spawnFn: () => child });
    const events: NormalisedEvent[] = [];
    adapter.streamEvents().on('event', (e) => events.push(e));
    await startPi(adapter, child);
    const done = adapter.sendPrompt('hello');
    await new Promise((r) => setTimeout(r, 30));
    (child as unknown as EventEmitter).emit('close', 1);
    await done;
    expect(events.some((e) => e.type === 'compaction' && e.payload.status === 'failed')).toBe(true);
  });

  it('emits at most one status:error per turn across legacy + message_end paths', async () => {
    const child = scriptedChild();
    const adapter = new PiAdapter({ spawnFn: () => child });
    const events: NormalisedEvent[] = [];
    adapter.streamEvents().on('event', (e) => events.push(e));

    const stdin = (child as unknown as { stdin: PassThrough }).stdin;
    let promptSeen: () => void = () => {};
    const onPrompt = new Promise<void>((res) => { promptSeen = res; });
    stdin.on('data', (d: Buffer) => {
      for (const line of d.toString().split('\n')) {
        if (!line.trim()) continue;
        try {
          const cmd = JSON.parse(line);
          if (cmd.type === 'prompt') promptSeen();
        } catch { /* ignore */ }
      }
    });

    await adapter.start({ sessionId: 'sx', conversationId: 'c', cwd: '/tmp', model: 'zai/glm-5v-turbo' });
    (child as unknown as { stdout: PassThrough }).stdout.write('{"type":"ready"}\n');

    const done = adapter.sendPrompt('hello');
    await onPrompt;
    const out = (child as unknown as { stdout: PassThrough }).stdout;

    // Legacy path (message_update k=error) emits BOTH {error} AND {status:error}
    // from the mapping. Then message_end emits a distinct error text. Without
    // the wrapper's status:error suppression, the legacy pass-through would
    // stack a second status:error on top of the wrapper's emit.
    out.write('{"type":"agent_start"}\n');
    out.write(JSON.stringify({
      type: 'message_update',
      assistantMessageEvent: { type: 'error', reason: 'stream oops' },
    }) + '\n');
    out.write(JSON.stringify({
      type: 'message_end',
      message: { role: 'assistant', stopReason: 'error', errorMessage: '429 different text' },
    }) + '\n');
    out.write(JSON.stringify({ type: 'agent_end', willRetry: false, messages: [] }) + '\n');
    await done;

    const statusErrors = events.filter((e) =>
      e.type === 'status' && (e.payload as { status?: string }).status === 'error'
    );
    expect(statusErrors).toHaveLength(1);

    const errorMessages = events
      .filter((e) => e.type === 'error')
      .map((e) => (e.payload as { message?: string }).message);
    expect(errorMessages).toContain('assistant stream oops');
    expect(errorMessages).toContain('429 different text');
  });
});

describe('appendPiPromptOptionArgs', () => {
  it('leaves args unchanged when options are omitted', () => {
    const args = ['--session-dir', '/tmp/pi'];
    appendPiPromptOptionArgs(args);
    expect(args).toEqual(['--session-dir', '/tmp/pi']);
  });

  it('leaves args unchanged for null or empty options', () => {
    const withNull = ['--session-dir', '/tmp/pi'];
    appendPiPromptOptionArgs(withNull, null);
    expect(withNull).toEqual(['--session-dir', '/tmp/pi']);
    const withEmpty = ['--session-dir', '/tmp/pi'];
    appendPiPromptOptionArgs(withEmpty, {});
    expect(withEmpty).toEqual(['--session-dir', '/tmp/pi']);
  });

  it('adds --thinking high for non-default thinking', () => {
    const args: string[] = [];
    appendPiPromptOptionArgs(args, { thinking: 'high' });
    expect(args).toEqual(['--thinking', 'high']);
  });

  it('adds --tools read,grep,find,ls for toolsProfile readOnly', () => {
    const args: string[] = [];
    appendPiPromptOptionArgs(args, { toolsProfile: 'readOnly' });
    expect(args).toEqual(['--tools', 'read,grep,find,ls']);
  });

  it('adds --no-tools for toolsProfile none', () => {
    const args: string[] = [];
    appendPiPromptOptionArgs(args, { toolsProfile: 'none' });
    expect(args).toEqual(['--no-tools']);
  });

  it('omits flags for default thinking and toolsProfile', () => {
    const args: string[] = [];
    appendPiPromptOptionArgs(args, { thinking: 'default', toolsProfile: 'default' });
    expect(args).toEqual([]);
  });

  it('appends thinking then toolsProfile after base flags', () => {
    const args = ['--session-dir', '/tmp/pi', '--provider', 'anthropic', '--model', 'claude'];
    appendPiPromptOptionArgs(args, { thinking: 'high', toolsProfile: 'readOnly' });
    expect(args).toEqual([
      '--session-dir', '/tmp/pi', '--provider', 'anthropic', '--model', 'claude',
      '--thinking', 'high',
      '--tools', 'read,grep,find,ls',
    ]);
  });

  it('accepts xhigh thinking', () => {
    const args: string[] = [];
    appendPiPromptOptionArgs(args, { thinking: 'xhigh' });
    expect(args).toEqual(['--thinking', 'xhigh']);
  });

  it('omits unrecognized thinking and toolsProfile values', () => {
    const args: string[] = [];
    appendPiPromptOptionArgs(args, { thinking: 'turbo', toolsProfile: 'write' });
    expect(args).toEqual([]);
  });
});

describe('PiAdapter — prompt options spawn argv', () => {
  it('respawns pi with --thinking high when sendPrompt receives thinking options', async () => {
    const children: ReturnType<typeof scriptedChild>[] = [];
    let lastArgs: string[] = [];
    let resolveSecond: (child: ReturnType<typeof scriptedChild>) => void;
    const secondChild = new Promise<ReturnType<typeof scriptedChild>>((resolve) => {
      resolveSecond = resolve;
    });
    const adapter = new PiAdapter({
      spawnFn: (_cmd, args) => {
        lastArgs = args;
        const child = scriptedChild();
        children.push(child);
        if (children.length === 2) resolveSecond(child);
        return child as never;
      },
    });

    await adapter.start({
      sessionId: 'sx',
      conversationId: 'c',
      cwd: '/tmp',
      model: 'anthropic/claude-sonnet-4-6',
    });
    (children[0] as unknown as { stdout: PassThrough }).stdout.write('{"type":"ready"}\n');

    const done = adapter.sendPrompt('hello', [], undefined, undefined, { thinking: 'high' });
    const child2 = await secondChild;
    (child2 as unknown as { stdout: PassThrough }).stdout.write('{"type":"ready"}\n');
    (child2 as unknown as { stdout: PassThrough }).stdout.write('{"type":"agent_start"}\n');
    (child2 as unknown as { stdout: PassThrough }).stdout.write(JSON.stringify({ type: 'agent_end', messages: [] }) + '\n');
    await done;

    expect(children).toHaveLength(2);
    expect(lastArgs).toContain('--thinking');
    expect(lastArgs[lastArgs.indexOf('--thinking') + 1]).toBe('high');
  });

  it('does not respawn when sendPrompt has no options', async () => {
    let spawnCount = 0;
    const child = scriptedChild();
    const adapter = new PiAdapter({
      spawnFn: () => {
        spawnCount++;
        return child as never;
      },
    });
    await adapter.start({ sessionId: 'sx', conversationId: 'c', cwd: '/tmp', model: 'anthropic/claude-sonnet-4-6' });
    (child as unknown as { stdout: PassThrough }).stdout.write('{"type":"ready"}\n');
    const done = adapter.sendPrompt('hello');
    (child as unknown as { stdout: PassThrough }).stdout.write('{"type":"agent_start"}\n');
    (child as unknown as { stdout: PassThrough }).stdout.write(JSON.stringify({ type: 'agent_end', messages: [] }) + '\n');
    await done;
    expect(spawnCount).toBe(1);
  });
});

describe('PiAdapter.deleteNativeSession', () => {
  it('unlinks the file at the absolute path (native_session_id IS the path for pi)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pi-sessions-'));
    const file = join(dir, 'sess.jsonl');
    writeFileSync(file, '{}');
    const adapter = new PiAdapter();
    await adapter.deleteNativeSession!(file);
    expect(existsSync(file)).toBe(false);
  });

  it('swallows ENOENT when the file is already gone', async () => {
    const adapter = new PiAdapter();
    await expect(adapter.deleteNativeSession!(join(tmpdir(), 'never-existed.jsonl'))).resolves.toBeUndefined();
  });

  it('is a no-op for an empty native session id', async () => {
    const adapter = new PiAdapter();
    await expect(adapter.deleteNativeSession!('')).resolves.toBeUndefined();
  });
});

describe('PiAdapter — conversation effort', () => {
  async function run(startEffort: any, sends: { effort?: any; options?: any }[]) {
    const children: ReturnType<typeof scriptedChild>[] = [];
    const argvs: string[][] = [];
    const adapter = new PiAdapter({
      spawnFn: (_cmd, args) => {
        argvs.push(args);
        const child = scriptedChild();
        children.push(child);
        // auto-ready each spawned child
        queueMicrotask(() => (child as any).stdout.write('{"type":"ready"}\n'));
        return child as never;
      },
    });
    await adapter.start({ sessionId: 'sx', conversationId: 'c', cwd: '/tmp', model: 'anthropic/claude-sonnet-4-6', effort: startEffort });
    for (const s of sends) {
      const done = adapter.sendPrompt('hi', [], undefined, s.effort, s.options);
      await new Promise((r) => setTimeout(r, 20));
      const out = (children[children.length - 1] as any).stdout;
      out.write('{"type":"agent_start"}\n');
      out.write(JSON.stringify({ type: 'agent_end', messages: [] }) + '\n');
      await done;
    }
    return argvs;
  }
  const thinking = (a: string[]) => a[a.indexOf('--thinking') + 1];

  it('passes conversation effort as --thinking on spawn', async () => {
    const argvs = await run('high', [{}]);
    expect(argvs).toHaveLength(1);
    expect(thinking(argvs[0])).toBe('high');
  });

  it('per-message options.thinking overrides conversation effort', async () => {
    const argvs = await run('high', [{ options: { thinking: 'low' } }]);
    expect(thinking(argvs[argvs.length - 1])).toBe('low');
  });

  it('respawns RPC when conversation effort changes on sendPrompt', async () => {
    const argvs = await run('low', [{ effort: 'max' }]);
    expect(argvs).toHaveLength(2);
    expect(thinking(argvs[1])).toBe('max');
  });
});

describe('PiAdapter textOnly', () => {
  const TOOL_FREE = [
    '--no-tools', '--no-mcp', '--no-session', '--no-extensions', '--no-skills', '--no-themes',
    '--no-prompt-templates', '--no-context-files', '--thinking', 'off', '--append-system-prompt', '',
  ];
  const cfg = { sessionId: 'sx', conversationId: '', cwd: '/tmp', model: 'openai-codex/gpt-6-luna' };

  it('spawns without tools, MCP, discovery or a session, and keeps one process across prompts', async () => {
    const child = scriptedChild((cmd, h) => {
      if (cmd.type !== 'prompt') return false;
      h.ok();
      h.stdout.write('{"type":"agent_end"}\n');
      return true;
    });
    const spawns: string[][] = [];
    const adapter = new PiAdapter({ spawnFn: (_c, a) => { spawns.push([...a]); return child; } });
    await adapter.start({ ...cfg, textOnly: true, textOnlySystemPrompt: 'be a voice', nativeSessionId: '/sess/s1.jsonl', effort: 'high' });
    (child as unknown as { stdout: PassThrough }).stdout.write('{"type":"ready"}\n');
    await adapter.sendPrompt('one');
    await adapter.sendPrompt('two');
    expect(spawns).toHaveLength(1);
    const args = spawns[0]!;
    expect(args).not.toContain('--session-dir');
    expect(args.join(' ')).toContain('--provider openai-codex --model gpt-6-luna');
    expect(args.join(' ')).toContain(TOOL_FREE.join(' '));
    expect(args.filter((a) => a === '--thinking')).toHaveLength(1);
    expect(args.slice(-2)).toEqual(['--system-prompt', 'be a voice']);
  });

  it('leaves a normal session unchanged', async () => {
    const spawns: string[][] = [];
    const adapter = new PiAdapter({ spawnFn: (_c, a) => { spawns.push([...a]); return scriptedChild(); } });
    await adapter.start(cfg);
    expect(spawns[0]).toContain('--session-dir');
    expect(spawns[0]).not.toContain('--no-tools');
  });

  it('sendPrompt rejects when pi refuses the prompt (signed out) instead of hanging', async () => {
    const child = scriptedChild((cmd, h) => {
      if (cmd.type !== 'prompt') return false;
      h.fail('No API key found for groq.');
      return true;
    });
    const adapter = new PiAdapter({ spawnFn: () => child });
    await startPi(adapter, child);
    await expect(adapter.sendPrompt('hi')).rejects.toThrow('No API key found for groq.');
  }, 2000);

  it('an interrupt sent before pi accepts the prompt is repeated once it has', async () => {
    let stdin = '';
    let accept = () => {};
    const child = scriptedChild((cmd, h) => {
      if (cmd.type !== 'prompt') return false;
      accept = () => h.ok({});
      return true;
    });
    (child as unknown as { stdin: PassThrough }).stdin.on('data', (d) => { stdin += d; });
    const adapter = new PiAdapter({ spawnFn: () => child });
    await startPi(adapter, child);
    const turn = adapter.sendPrompt('hi');
    await new Promise((r) => setTimeout(r, 15));
    adapter.interruptTurn();
    accept();
    await new Promise((r) => setTimeout(r, 15));
    expect(stdin.match(/"abort"/g)).toHaveLength(2);
    (child as unknown as { stdout: PassThrough }).stdout.write('{"type":"agent_end"}\n');
    await turn;
  }, 2000);
});
