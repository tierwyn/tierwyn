import { describe, expect, it } from 'vitest';
import { isCallRunning } from './callRunning.js';

const base = { callConversationId: 'c1', conversationId: 'c1', agentStatus: 'idle' as const };

describe('isCallRunning', () => {
  it('is false once the turn is done even if a hold-open session is still active', () => {
    expect(isCallRunning({ ...base, conversationStatuses: { c1: 'done' }, activeConversationIds: ['c1'] })).toBe(false);
  });
  it('is true while running or waiting on an interaction', () => {
    expect(isCallRunning({ ...base, conversationStatuses: { c1: 'running' } })).toBe(true);
    expect(isCallRunning({ ...base, conversationStatuses: { c1: 'waiting' } })).toBe(true);
  });
  it('tracks the call conversation, not the viewed one', () => {
    expect(isCallRunning({ ...base, conversationId: 'c2', conversationStatuses: { c1: 'running', c2: 'idle' } })).toBe(true);
  });
  it('falls back to activeConversationIds, then the viewed agentStatus', () => {
    expect(isCallRunning({ ...base, activeConversationIds: ['c1'] })).toBe(true);
    expect(isCallRunning({ ...base, agentStatus: 'running' })).toBe(true);
  });
});
