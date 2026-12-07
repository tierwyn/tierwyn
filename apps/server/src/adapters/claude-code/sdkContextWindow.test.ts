import { describe, it, expect } from 'vitest';
import { sdkContextWindow } from './index.js';

describe('sdkContextWindow', () => {
  it('picks the active model, not a subagent model', () => {
    const mu = {
      'claude-haiku-4-5': { contextWindow: 200_000 },
      'claude-haiku-5-5': { contextWindow: 1_000_000 },
    };
    expect(sdkContextWindow(mu, 'claude-haiku-5-5')).toBe(1_000_000);
  });

  it('matches canonicalModel and falls back to a lone entry', () => {
    expect(sdkContextWindow({ 'us.anthropic.x': { contextWindow: 1e6, canonicalModel: 'claude-x' } }, 'claude-x')).toBe(1e6);
    expect(sdkContextWindow({ 'claude-y': { contextWindow: 400_000 } }, '')).toBe(400_000);
  });

  it('returns undefined when ambiguous or missing', () => {
    expect(sdkContextWindow({ a: { contextWindow: 1 }, b: { contextWindow: 2 } }, 'c')).toBeUndefined();
    expect(sdkContextWindow(undefined, 'c')).toBeUndefined();
    expect(sdkContextWindow({ c: { contextWindow: 0 } }, 'c')).toBeUndefined();
  });
});
