import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { callButtonAction, resolveStart } from './callButton.js';

describe('callButtonAction', () => {
  it('hangs up only from the chat that hosts the call', () => {
    expect(callButtonAction({ hereLive: true, starting: false })).toBe('hangup');
  });
  it('goes through start() (which confirms) from another chat', () => {
    expect(callButtonAction({ hereLive: false, starting: false })).toBe('start');
  });
  it('cancels a call that is still starting', () => {
    expect(callButtonAction({ hereLive: false, starting: true })).toBe('hangup');
  });
});

describe('resolveStart', () => {
  it('starts without asking when no call is active', () => {
    const confirm = vi.fn();
    expect(resolveStart({ active: false, callConversationId: null, conversationId: 'b', confirm })).toBe('start');
    expect(confirm).not.toHaveBeenCalled();
  });
  it('asks before replacing a call in another chat; declining does nothing', () => {
    const confirm = vi.fn(() => false);
    expect(resolveStart({ active: true, callConversationId: 'a', conversationId: 'b', confirm })).toBe('ignore');
    expect(confirm).toHaveBeenCalledOnce();
  });
  it('accepting replaces the call', () => {
    expect(resolveStart({ active: true, callConversationId: 'a', conversationId: 'b', confirm: () => true })).toBe('replace');
  });
  it('ignores a start in the chat already on the call', () => {
    const confirm = vi.fn();
    expect(resolveStart({ active: true, callConversationId: 'a', conversationId: 'a', confirm })).toBe('ignore');
    expect(confirm).not.toHaveBeenCalled();
  });
});

describe('Call button wiring', () => {
  const app = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8');
  it('App shows and handles the button by the viewed chat, not by any active call', () => {
    expect(app).toContain('callActive={callHereLive}');
    expect(app).toContain('callButtonAction({ hereLive: callHereLive, starting: voiceCall.starting })');
    expect(app).not.toContain('if (voiceCall.active || voiceCall.starting) voiceCall.hangup()');
  });
});
