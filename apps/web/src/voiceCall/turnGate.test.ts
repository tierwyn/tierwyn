import { describe, expect, it } from 'vitest';
import { decideIncomingTurn } from './turnGate.js';

describe('decideIncomingTurn', () => {
  it('does not let a report abort an in-flight utterance', () => {
    expect(decideIncomingTurn('report', 'utterance', false)).toBe('queue');
  });

  it('queues a second utterance instead of cancelling the first', () => {
    expect(decideIncomingTurn('utterance', 'utterance', false)).toBe('queue');
  });

  it('barges in when TTS is playing', () => {
    expect(decideIncomingTurn('utterance', 'hello', true)).toBe('barge');
    expect(decideIncomingTurn('utterance', null, true)).toBe('barge');
  });

  it('sends when idle', () => {
    expect(decideIncomingTurn('utterance', null, false)).toBe('send');
    expect(decideIncomingTurn('report', null, false)).toBe('send');
    expect(decideIncomingTurn('hello', null, false)).toBe('send');
  });

  it('skips a stacked report or hello', () => {
    expect(decideIncomingTurn('report', 'report', false)).toBe('skip');
    expect(decideIncomingTurn('hello', 'hello', false)).toBe('skip');
  });

  it('sends a flush when idle and skips it while a turn is in flight', () => {
    expect(decideIncomingTurn('flush', null, false)).toBe('send');
    expect(decideIncomingTurn('flush', 'utterance', false)).toBe('skip');
    expect(decideIncomingTurn('flush', 'hello', false)).toBe('skip');
  });

  it('queues report behind an in-flight progress turn', () => {
    expect(decideIncomingTurn('report', 'progress', false)).toBe('queue');
  });

  it('sends progress when idle and skips it whenever any turn is in flight', () => {
    expect(decideIncomingTurn('progress', null, false)).toBe('send');
    expect(decideIncomingTurn('progress', 'utterance', false)).toBe('skip');
    expect(decideIncomingTurn('progress', 'report', false)).toBe('skip');
    expect(decideIncomingTurn('progress', 'hello', false)).toBe('skip');
    expect(decideIncomingTurn('progress', 'progress', false)).toBe('skip');
  });

  it('queues btw turns behind any in-flight turn so answers are not dropped', () => {
    expect(decideIncomingTurn('btw', 'utterance', false)).toBe('queue');
    expect(decideIncomingTurn('btw', 'progress', false)).toBe('queue');
    expect(decideIncomingTurn('btw', 'hello', false)).toBe('queue');
    expect(decideIncomingTurn('btw', 'report', false)).toBe('queue');
    expect(decideIncomingTurn('btw', 'flush', false)).toBe('queue');
    expect(decideIncomingTurn('btw', null, false)).toBe('send');
  });
});
