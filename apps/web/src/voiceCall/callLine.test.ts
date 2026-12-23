import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { createCallLine, discardRecording, endLine, startSegment, forwardRoute, ignoreHeard, settleLine } from './callLine.js';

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

describe('ignoreHeard', () => {
  it('relabels only the last heard caption and keeps held words, except on a flush', () => {
    const a = mk('a');
    a.prefix = 'tell Opus to';
    a.captions = [
      { id: 1, kind: 'you', text: 'tell Opus to' },
      { id: 2, kind: 'you', text: 'Thank you for watching!' },
      { id: 3, kind: 'voice', text: 'On it.' },
    ];
    ignoreHeard(a, false);
    expect(a.captions.map((c) => c.kind)).toEqual(['you', 'ignored', 'voice']);
    expect(a.prefix).toBe('tell Opus to');
    ignoreHeard(a, true);
    expect(a.prefix).toBe('');
  });
});

describe('discardRecording: cancel drops the whole recording, and only it', () => {
  const audio = (s: string) => new Blob([s]);

  it('drops a segment already transcribed, keeping words held from before', () => {
    const a = mk('a');
    a.prefix = 'earlier words';
    startSegment(a, 7);
    a.prefix = 'earlier words first minute';
    startSegment(a, 7);
    a.prefix = 'earlier words first minute second minute';
    a.captions = [{ id: 1, kind: 'you', text: 'earlier words' }, { id: 2, kind: 'you', text: 'first minute', rec: 7 }];
    a.inFlightRec = undefined;
    expect(discardRecording(a, 7)).toBeNull();
    expect(a.prefix).toBe('earlier words');
    expect(a.captions.map((c) => c.id)).toEqual([1]);
  });

  it('aborts the segment in flight, drops queued ones, and hands back the next other item', () => {
    const a = mk('a'); const ac = new AbortController();
    a.turnQueue.offer('utterance', false); startSegment(a, 7); a.abort = ac;
    a.turnQueue.enqueueAudio({ audio: audio('seg'), hold: true, rec: 7 });
    a.turnQueue.enqueueReport();
    expect(discardRecording(a, 7)).toEqual({ kind: 'report' });
    expect(ac.signal.aborted).toBe(true);
    expect(a.turnQueue.pendingCount).toBe(0);
    expect(a.turnQueue.inFlightKind).toBeNull();
  });

  it('leaves the previous recording alone while it is still being transcribed', () => {
    const a = mk('a'); const ac = new AbortController();
    a.turnQueue.offer('utterance', false); startSegment(a, 7); a.abort = ac;
    a.turnQueue.enqueueAudio({ audio: audio('last clip of 7') });
    a.turnQueue.enqueueAudio({ audio: audio('seg of 9'), hold: true, rec: 9 });
    expect(discardRecording(a, 9)).toBeNull();
    expect(ac.signal.aborted).toBe(false);
    expect(a.turnQueue.pendingCount).toBe(1);
  });
});
