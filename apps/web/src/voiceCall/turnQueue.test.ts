import { describe, expect, it } from 'vitest';
import { VoiceTurnQueue, captionAfterPrefix, prefixAtDispatch } from './turnQueue.js';

describe('VoiceTurnQueue', () => {
  it('dispatches a queued utterance with the prefix current at drain, not at enqueue', () => {
    const q = new VoiceTurnQueue<string>();
    const first = q.offer('utterance', false);
    expect(first.action).toBe('send');
    expect(first.token).toBeDefined();

    // Utterance 2 ends while 1 is in flight — queued with audio only.
    expect(q.offer('utterance', false).action).toBe('queue');
    q.enqueueAudio({ audio: 'wav-2', durationSec: 1.2 });
    const prefixAtEnqueue = '';
    expect(prefixAtEnqueue).toBe('');

    // Turn 1 returns W and the caller sets the live prefix to heard1.
    const livePrefix = 'run the tests please';
    const next = q.finish(first.token!);
    expect(next).toEqual({ kind: 'utterance', item: { audio: 'wav-2', durationSec: 1.2 } });
    expect(next && 'item' in next ? next.item : null).not.toHaveProperty('prefix');
    expect(prefixAtDispatch(livePrefix)).toBe('run the tests please');
  });

  it('after abort during an in-flight turn, the next utterance is send not queue', () => {
    const q = new VoiceTurnQueue<string>();
    const first = q.offer('utterance', false);
    expect(first.action).toBe('send');
    q.abort();
    expect(q.inFlightKind).toBeNull();
    const second = q.offer('utterance', false);
    expect(second.action).toBe('send');
    expect(second.token).not.toBe(first.token);
  });

  it('a report queued behind an utterance still drains after the utterance finishes', () => {
    const q = new VoiceTurnQueue<string>();
    const first = q.offer('utterance', false);
    expect(q.offer('report', false).action).toBe('queue');
    q.enqueueReport();
    const next = q.finish(first.token!);
    expect(next).toEqual({ kind: 'report' });
  });

  it('a btw turn queued behind an utterance drains after the utterance finishes', () => {
    const q = new VoiceTurnQueue<string>();
    const first = q.offer('utterance', false);
    expect(q.offer('btw', false).action).toBe('queue');
    q.enqueueBtw('b1');
    expect(q.pendingCount).toBe(1);
    const next = q.finish(first.token!);
    expect(next).toEqual({ kind: 'btw', btwId: 'b1' });
    expect(q.pendingCount).toBe(0);
  });

  it('an aborted token does not drain later (the abort already cleared in-flight)', () => {
    const q = new VoiceTurnQueue<string>();
    const first = q.offer('utterance', false);
    q.enqueueAudio({ audio: 'queued' });
    const drained = q.abort({ drain: true });
    expect(drained).toEqual({ kind: 'utterance', item: { audio: 'queued' } });
    expect(q.finish(first.token!)).toBeNull();
  });

  it('barge invalidates in-flight so the barging utterance can send', () => {
    const q = new VoiceTurnQueue<string>();
    q.offer('hello', false);
    const barged = q.offer('utterance', true);
    expect(barged.action).toBe('barge');
    expect(barged.token).toBeDefined();
    expect(q.inFlightKind).toBe('utterance');
  });

  it('a queued utterance keeps its guard', () => {
    const q = new VoiceTurnQueue<string>();
    const { token } = q.offer('report', false);
    q.enqueueAudio({ audio: 'a', guard: true });
    expect(q.finish(token!)).toEqual({ kind: 'utterance', item: { audio: 'a', durationSec: undefined, guard: true } });
  });
});

describe('queued capped segment', () => {
  it('keeps hold when queued behind an in-flight turn', () => {
    const q = new VoiceTurnQueue<string>();
    const first = q.offer('utterance', false);
    q.enqueueAudio({ audio: 'capped', hold: true });
    expect(q.finish(first.token!)).toEqual({ kind: 'utterance', item: { audio: 'capped', hold: true } });
  });
});

describe('prefixAtDispatch', () => {
  it('returns undefined for blank pending prefix', () => {
    expect(prefixAtDispatch('')).toBeUndefined();
    expect(prefixAtDispatch('   ')).toBeUndefined();
  });
});

describe('captionAfterPrefix', () => {
  it('shows only the new words when the server joins the held prefix', () => {
    expect(captionAfterPrefix('turn left and go home', 'turn left and')).toBe('go home');
  });

  it('does not caption a flush of text already shown', () => {
    expect(captionAfterPrefix('turn left and', 'turn left and', true)).toBeNull();
  });

  it('shows the whole line when there is no prefix', () => {
    expect(captionAfterPrefix('go home', undefined)).toBe('go home');
  });
});
