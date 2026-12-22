import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { createCallLine, endLine, forwardRoute, settleLine } from './callLine.js';

const mk = (id: string) => createCallLine({ callId: `call-${id}`, conversationId: id, title: id });

describe('CallLine', () => {
  it('routes a forward by its own line, not by what is on screen', () => {
    expect(forwardRoute(mk('a'), 'a')).toEqual({ via: 'composer' });
    expect(forwardRoute(mk('a'), 'b')).toEqual({ via: 'server', callId: 'call-a' });
  });
  it('uses the new id when the line was resumed while a send was pending', () => {
    const a = mk('a');
    a.callId = 'call-a2';
    expect(forwardRoute(a, 'b')).toEqual({ via: 'server', callId: 'call-a2' });
  });
  it('settle fires the pending send and flushes an unfinished prefix once', () => {
    const a = mk('a'); const sent = vi.fn(); const flush = vi.fn();
    a.sendWindow.arm({ text: 'deploy it', delayMs: 3000, onSend: sent });
    a.sendWindow.pause(); a.sendHeld = true; a.prefix = 'and then';
    settleLine(a, flush); settleLine(a, flush);
    expect(sent).toHaveBeenCalledOnce();
    expect(flush.mock.calls).toEqual([['and then']]);
    expect(a.prefix).toBe('');
  });
  it('settle waits while a turn is in flight: that turn decides the send', () => {
    const a = mk('a'); const sent = vi.fn();
    a.sendWindow.arm({ text: 'x', delayMs: 3000, onSend: sent });
    const { token } = a.turnQueue.offer('utterance', false);
    settleLine(a, vi.fn());
    expect(sent).not.toHaveBeenCalled();
    a.turnQueue.finish(token!);
    settleLine(a, vi.fn());
    expect(sent).toHaveBeenCalledOnce();
  });
  it('an ended line sends nothing', () => {
    const a = mk('a'); const sent = vi.fn();
    a.sendWindow.arm({ text: 'x', delayMs: 3000, onSend: sent });
    endLine(a); settleLine(a, vi.fn());
    expect(sent).not.toHaveBeenCalled();
  });
  it('the hook has no global "current call" ids left to re-read', () => {
    const src = readFileSync(new URL('../useVoiceCall.ts', import.meta.url), 'utf8');
    for (const gone of ['callIdRef', 'callConvRef', 'sendWindowRef', 'turnQueueRef', 'pendingPrefixRef']) {
      expect(src).not.toContain(gone);
    }
  });
});
