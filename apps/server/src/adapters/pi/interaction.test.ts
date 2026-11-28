import { describe, it, expect } from 'vitest';
import { vi } from 'vitest';
import { mapPiEvent } from './mapping.js';
import { PiAdapter } from './index.js';

describe('mapPiEvent permission frame', () => {
  it('maps a Pi permission_request to interaction_request', () => {
    const out = mapPiEvent({
      type: 'permission_request',
      id: 'pi-perm-1',
      toolName: 'shell',
      args: { command: 'rm test.txt' },
    });
    expect(out).toHaveLength(1);
    expect(out[0].type).toBe('interaction_request');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const p = (out[0] as any).payload;
    expect(p.kind).toBe('permission');
    expect(p.toolName).toBe('shell');
    expect(p.requestId).toBe('pi-perm-1');
  });
});

describe('PiAdapter permission_request handling', () => {
  const frame = { type: 'permission_request', id: 'p1', toolName: 'shell', args: {} };
  function setup(mode: 'bypass' | 'questions' | 'prompt') {
    const a = new PiAdapter({ interactionMode: mode });
    const notify = vi.fn();
    (a as any)._rpc = { notify };
    const events: any[] = [];
    a.streamEvents().on('event', (e) => events.push(e));
    (a as any)._onPiEvent(frame);
    return { notify, events };
  }

  it('auto-allows permission_request without emitting interaction_request in bypass and questions modes', () => {
    for (const mode of ['bypass', 'questions'] as const) {
      const { notify, events } = setup(mode);
      expect(notify).toHaveBeenCalledWith({ type: 'permission_response', id: 'p1', decision: 'allow' });
      expect(events.filter((e) => e.type === 'interaction_request')).toHaveLength(0);
    }
  });

  it('emits interaction_request card in prompt mode', () => {
    const { notify, events } = setup('prompt');
    expect(notify).not.toHaveBeenCalled();
    expect(events.filter((e) => e.type === 'interaction_request')).toHaveLength(1);
  });
});

describe('PiAdapter prompt-mode caveat notice', () => {
  async function run(mode: 'bypass' | 'questions' | 'prompt') {
    const a = new PiAdapter({ interactionMode: mode });
    (a as any)._rpc = {};
    (a as any)._readyError = new Error('stop here');
    const events: any[] = [];
    a.streamEvents().on('event', (e) => events.push(e));
    await a.sendPrompt('one').catch(() => {});
    await a.sendPrompt('two').catch(() => {});
    return events.filter((e) => e.type === 'message' && /permission_request/.test(e.payload.chunk));
  }

  it('emits exactly one notice across two prompts in prompt mode', async () => {
    expect(await run('prompt')).toHaveLength(1);
  });
  it('emits none in bypass or questions mode', async () => {
    expect(await run('bypass')).toHaveLength(0);
    expect(await run('questions')).toHaveLength(0);
  });
});
