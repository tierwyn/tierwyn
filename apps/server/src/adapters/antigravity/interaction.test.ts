import { describe, it, expect } from 'vitest';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import { createInterface } from 'readline';
import type { NormalisedEvent } from '@tierwyn/shared';
import { AntigravityAdapter, detectPermissionBlock } from './index.js';

function fakeAcpChild(onMessage: (msg: Record<string, unknown>, write: (o: unknown) => void) => void) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const proc = new EventEmitter() as EventEmitter & {
    stdin: PassThrough;
    stdout: PassThrough;
    stderr: PassThrough;
    kill: () => void;
  };
  proc.stdin = stdin;
  proc.stdout = stdout;
  proc.stderr = stderr;
  proc.kill = () => {};

  const write = (obj: unknown) => stdout.write(JSON.stringify(obj) + '\n');
  const rl = createInterface({ input: stdin });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    onMessage(JSON.parse(line) as Record<string, unknown>, write);
  });
  return { proc, write };
}

describe('antigravity permission-block detection', () => {
  it('flags a permission-denied result line', () => {
    const msg = detectPermissionBlock('Error: tool "bash" requires approval (permission denied)');
    expect(msg).toContain('needed approval');
  });
  it('returns null for normal output', () => {
    expect(detectPermissionBlock('Creating file index.ts')).toBeNull();
  });
  it('flags needs your approval', () => {
    expect(detectPermissionBlock('This action needs your approval')).toContain('needed approval');
  });
  it('does not flag structured JSON frames containing approval or permission phrases', () => {
    const jsonMessage = JSON.stringify({
      event: 'step_update',
      step: { content: 'There is 1 proposed feature awaiting approval' },
    });
    expect(detectPermissionBlock(jsonMessage)).toBeNull();

    const jsonToolResult = JSON.stringify({
      event: 'tool_result',
      content: 'tcpdump / nmap: permission denied (NET_RAW)',
    });
    expect(detectPermissionBlock(jsonToolResult)).toBeNull();
  });
});

describe('AntigravityAdapter ACP session/request_permission', () => {
  it('auto-allows permission_request in bypass mode via pickAcpAutoAllow (prefers allow_once)', async () => {
    const replies: Record<string, unknown>[] = [];
    const { proc } = fakeAcpChild((msg, write) => {
      if (msg.method === 'initialize') {
        write({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
      } else if (msg.method === 'session/new') {
        write({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            sessionId: '11111111-1111-1111-1111-111111111111',
            modes: { currentModeId: 'default', availableModes: [{ id: 'default' }, { id: 'accept-edits' }, { id: 'plan' }] },
          },
        });
      } else if (msg.method === 'session/set_mode') {
        write({ jsonrpc: '2.0', id: msg.id, result: {} });
      } else if (msg.method === 'session/prompt') {
        write({
          jsonrpc: '2.0',
          id: 99,
          method: 'session/request_permission',
          params: {
            toolCall: { title: 'run_command: ls' },
            options: [
              { optionId: 'always', kind: 'allow_always', name: 'Always allow' },
              { optionId: 'once', kind: 'allow_once', name: 'Allow once' },
              { optionId: 'deny', kind: 'reject_once', name: 'Deny' },
            ],
          },
        });
        setTimeout(() => {
          write({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        }, 15);
      } else if (msg.id === 99 && msg.result) {
        replies.push(msg.result as Record<string, unknown>);
      }
    });

    const adapter = new AntigravityAdapter({
      interactionMode: 'bypass',
      spawn: (() => proc) as never,
      probeRateLimits: async () => ({}),
      settingsPath: null,
    });
    const events: NormalisedEvent[] = [];
    adapter.streamEvents().on('event', (e) => events.push(e));

    await adapter.start({ sessionId: 's1', conversationId: 'c1', cwd: '/tmp', model: '' });
    await adapter.sendPrompt('run ls');

    expect(replies).toEqual([{ outcome: { outcome: 'selected', optionId: 'once' } }]);
    expect(events.filter((e) => e.type === 'interaction_request')).toHaveLength(0);
    await adapter.stop();
  });

  it('emits interaction_request and resolves via respondToInteraction in prompt mode', async () => {
    const replies: Record<string, unknown>[] = [];
    let promptReqId: unknown = null;
    let finishPrompt: (() => void) | null = null;
    const { proc } = fakeAcpChild((msg, write) => {
      if (msg.method === 'initialize') {
        write({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
      } else if (msg.method === 'session/new') {
        write({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            sessionId: '22222222-2222-2222-2222-222222222222',
            modes: { currentModeId: 'default', availableModes: [{ id: 'default' }, { id: 'accept-edits' }, { id: 'plan' }] },
          },
        });
      } else if (msg.method === 'session/set_mode') {
        write({ jsonrpc: '2.0', id: msg.id, result: {} });
      } else if (msg.method === 'session/prompt') {
        promptReqId = msg.id;
        finishPrompt = () => write({ jsonrpc: '2.0', id: promptReqId, result: { stopReason: 'end_turn' } });
        write({
          jsonrpc: '2.0',
          id: 77,
          method: 'session/request_permission',
          params: {
            description: 'Execute shell command',
            options: [
              { optionId: 'allow_1', kind: 'allow_once' },
              { optionId: 'reject_1', kind: 'reject_once' },
            ],
          },
        });
      } else if (msg.id === 77 && msg.result) {
        replies.push(msg.result as Record<string, unknown>);
        finishPrompt?.();
      }
    });

    const adapter = new AntigravityAdapter({
      interactionMode: 'prompt',
      spawn: (() => proc) as never,
      probeRateLimits: async () => ({}),
      settingsPath: null,
    });
    const events: NormalisedEvent[] = [];
    adapter.streamEvents().on('event', (e) => {
      events.push(e);
      if (e.type === 'interaction_request') {
        adapter.respondToInteraction(e.payload.requestId, { selection: ['allow_1'] });
      }
    });

    await adapter.start({ sessionId: 's2', conversationId: 'c2', cwd: '/tmp', model: '' });
    await adapter.sendPrompt('run ls');

    const req = events.find((e) => e.type === 'interaction_request');
    expect(req).toBeDefined();
    if (req && req.type === 'interaction_request') {
      expect(req.payload.kind).toBe('permission');
      expect(req.payload.prompt).toBe('Execute shell command');
      expect(req.payload.choices).toEqual([
        { id: 'allow_1', label: 'Allow once' },
        { id: 'reject_1', label: 'Deny' },
      ]);
    }
    expect(events.some((e) => e.type === 'interaction_resolved')).toBe(true);
    expect(replies).toEqual([{ outcome: { outcome: 'selected', optionId: 'allow_1' } }]);
    await adapter.stop();
  });
});

