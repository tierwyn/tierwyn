import { describe, expect, it } from 'vitest';
import { deriveChip } from './chip.js';

const idle = {
  muted: false, holding: false, ttsPlaying: false, thinking: false, hearing: false, agentRunning: false,
};

describe('deriveChip', () => {
  it('shows a push-to-talk press while an earlier turn is still thinking', () => {
    expect(deriveChip({ ...idle, thinking: true, holding: true, hearing: true })).toBe('hearing');
  });

  it('keeps the other priorities', () => {
    expect(deriveChip({ ...idle, muted: true, holding: true })).toBe('muted');
    expect(deriveChip({ ...idle, ttsPlaying: true, thinking: true })).toBe('speaking');
    expect(deriveChip({ ...idle, thinking: true, hearing: true })).toBe('thinking');
    expect(deriveChip({ ...idle, agentRunning: true })).toBe('agent');
    expect(deriveChip(idle)).toBe('listening');
  });
});
