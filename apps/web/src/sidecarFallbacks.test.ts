import { describe, it, expect } from 'vitest';
import {
  fallbackBudgetHint,
  fallbackProblem,
  fallbackUsableForChip,
  isDuplicateFallback,
  moveItem,
  newFallback,
} from './sidecarFallbacks.js';
import type { DirectLlmProfile, SidecarFallbackTarget, SidecarSiteRoute } from '@tierwyn/shared';

const profiles: DirectLlmProfile[] = [
  {
    id: 'cleanup',
    label: 'Cleanup',
    provider: 'openai',
    providerValues: {} as never,
    baseUrl: 'http://a.local/v1',
    apiKey: '',
    model: 'm-a',
    timeoutSecs: 20,
    configured: true,
  },
  {
    id: 'enhancer',
    label: 'Enhancer',
    provider: 'openai',
    providerValues: {} as never,
    baseUrl: 'http://b.local/v1',
    apiKey: '',
    model: 'm-b',
    timeoutSecs: 60,
    configured: true,
  },
];

const adapters = [
  { type: 'pi', supportsToolsOff: true, supportsReadOnly: false },
  { type: 'claude-code', supportsToolsOff: true, supportsReadOnly: true },
];

describe('moveItem', () => {
  it('moves in the middle and does not mutate the input', () => {
    const src = ['a', 'b', 'c'];
    expect(moveItem(src, 1, -1)).toEqual(['b', 'a', 'c']);
    expect(src).toEqual(['a', 'b', 'c']);
    expect(moveItem(src, 1, 1)).toEqual(['a', 'c', 'b']);
  });

  it('is unchanged at both ends', () => {
    const src = ['a', 'b', 'c'];
    expect(moveItem(src, 0, -1)).toEqual(['a', 'b', 'c']);
    expect(moveItem(src, 2, 1)).toEqual(['a', 'b', 'c']);
  });
});

describe('newFallback', () => {
  it('copies only the primary backend', () => {
    const route: SidecarSiteRoute = {
      backend: 'agent_oneshot',
      adapter: 'pi',
      model: 'glm',
    };
    expect(newFallback(route)).toEqual({ backend: 'agent_oneshot' });
  });
});

describe('isDuplicateFallback', () => {
  it('two half-filled rows are not duplicates', () => {
    const list: SidecarFallbackTarget[] = [
      { backend: 'direct' },
      { backend: 'direct' },
    ];
    expect(isDuplicateFallback(list, 0, list[0]!, profiles)).toBe(false);
    expect(isDuplicateFallback(list, 1, list[1]!, profiles)).toBe(false);
  });

  it('two profiles for the same endpoint and model are duplicates', () => {
    const sameUrl: DirectLlmProfile[] = [
      { ...profiles[0]!, id: 'a', model: 'same-m', baseUrl: 'http://same.local/v1' },
      { ...profiles[1]!, id: 'b', model: 'same-m', baseUrl: 'http://same.local/v1' },
    ];
    const list: SidecarFallbackTarget[] = [
      { backend: 'direct', profile: 'a' },
      { backend: 'direct', profile: 'b' },
    ];
    expect(isDuplicateFallback(list, 1, list[1]!, sameUrl)).toBe(true);
  });
});

describe('fallbackProblem', () => {
  const route: SidecarSiteRoute = { backend: 'direct', profile: 'cleanup' };
  const ctx = { profiles, adapters };

  it('pick a profile', () => {
    expect(fallbackProblem('tts', route, { backend: 'direct' }, ctx)).toBe('pick a profile');
  });

  it('pick an adapter', () => {
    expect(fallbackProblem('tts', route, { backend: 'agent_oneshot' }, ctx)).toBe('pick an adapter');
  });

  it('pick a model', () => {
    expect(fallbackProblem('tts', route, { backend: 'agent_oneshot', adapter: 'pi' }, ctx)).toBe('pick a model');
  });

  it('profile not configured', () => {
    const unconfigured = [{ ...profiles[0]!, configured: false }];
    expect(fallbackProblem('tts', route, { backend: 'direct', profile: 'cleanup' }, {
      profiles: unconfigured, adapters,
    })).toBe('profile not configured');
  });

  it('cannot read the repo when the primary is read-only', () => {
    expect(fallbackProblem(
      'commit',
      { backend: 'agent_readonly', adapter: 'claude-code', model: 'haiku' },
      { backend: 'agent_oneshot', adapter: 'pi', model: 'glm' },
      ctx,
    )).toBe('cannot read the repo');
  });

  it('not used for project reads on enhance with a read-only primary', () => {
    expect(fallbackProblem(
      'enhance',
      { backend: 'agent_readonly', adapter: 'claude-code', model: 'haiku' },
      { backend: 'direct', profile: 'cleanup' },
      ctx,
    )).toBe('not used for project reads');
  });

  it('same as the primary', () => {
    expect(fallbackProblem(
      'tts',
      { backend: 'direct', profile: 'cleanup' },
      { backend: 'direct', profile: 'cleanup' },
      ctx,
    )).toBe('same as the primary');
  });

  it('adapter cannot run this mode', () => {
    expect(fallbackProblem(
      'commit',
      { backend: 'direct' },
      { backend: 'agent_readonly', adapter: 'pi', model: 'glm' },
      ctx,
    )).toBe('adapter cannot run this mode');
  });
});

describe('fallbackBudgetHint', () => {
  it('commit hint contains 150, 120 and 30', () => {
    const hint = fallbackBudgetHint('commit', { backend: 'direct' });
    expect(hint).toContain('150');
    expect(hint).toContain('120');
    expect(hint).toContain('30');
  });

  it('transcribe hint without a site timeout contains no number', () => {
    const hint = fallbackBudgetHint('transcribe', { backend: 'direct' });
    expect(hint).not.toMatch(/\d/);
  });

  it('enhance hint without a site timeout mentions the 150 s cap without a double period', () => {
    const hint = fallbackBudgetHint('enhance', { backend: 'direct' });
    expect(hint).toContain('150');
    expect(hint).toMatch(/timeout, at most 150 s\.$/);
    expect(hint).not.toMatch(/\.\./);
    expect(hint).not.toMatch(/timeout\.,/);
  });
});

describe('fallbackUsableForChip', () => {
  it('counts not used for project reads as usable', () => {
    expect(fallbackUsableForChip(null)).toBe(true);
    expect(fallbackUsableForChip('not used for project reads')).toBe(true);
    expect(fallbackUsableForChip('cannot read the repo')).toBe(false);
    expect(fallbackUsableForChip('pick a profile')).toBe(false);
  });
});
