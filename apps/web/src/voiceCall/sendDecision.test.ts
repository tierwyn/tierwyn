import { describe, expect, it } from 'vitest';
import { decideCallSend, lastPendingInteraction } from './sendDecision.js';

describe('decideCallSend', () => {
  it('blocks when no profile is selected', () => {
    expect(decideCallSend({
      agentStatus: 'idle',
      hasProfile: false,
      pendingInteraction: false,
      steerClass: 'live',
    })).toEqual({ action: 'blocked', note: 'Pick an agent in the app first.' });
  });

  it('blocks a pending interaction_request', () => {
    expect(decideCallSend({
      agentStatus: 'waiting',
      hasProfile: true,
      pendingInteraction: true,
      steerClass: 'live',
    })).toEqual({ action: 'blocked', note: "It's waiting for your approval on screen." });
  });

  it('prompts when idle, done, or error', () => {
    for (const agentStatus of ['idle', 'done', 'error', 'none', 'waiting']) {
      expect(decideCallSend({
        agentStatus,
        hasProfile: true,
        pendingInteraction: false,
        steerClass: 'live',
      })).toEqual({ action: 'prompt' });
    }
  });

  it('lastPendingInteraction is id-keyed, not a counter', () => {
    const events = [
      { type: 'interaction_request', payload: { requestId: 'a' } },
      { type: 'interaction_resolved', payload: { requestId: 'a' } },
      { type: 'interaction_request', payload: { requestId: 'b' } },
      { type: 'interaction_resolved', payload: { requestId: 'missing' } },
    ];
    expect(lastPendingInteraction(events)?.payload?.requestId).toBe('b');
    expect(lastPendingInteraction([
      { type: 'interaction_request', payload: { requestId: 'a' } },
      { type: 'interaction_resolved', payload: { requestId: 'a' } },
    ])).toBeUndefined();
  });

  it('steers with intent auto when running and live', () => {
    expect(decideCallSend({
      agentStatus: 'running',
      hasProfile: true,
      pendingInteraction: false,
      steerClass: 'live',
    })).toEqual({ action: 'steer' });
  });

  it('steers queued (never force) when running and queue/force', () => {
    for (const steerClass of ['queue', 'force'] as const) {
      expect(decideCallSend({
        agentStatus: 'running',
        hasProfile: true,
        pendingInteraction: false,
        steerClass,
      })).toEqual({
        action: 'steer',
        note: "I'll pass it on when it finishes.",
      });
    }
  });
});
