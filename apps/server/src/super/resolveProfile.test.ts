import { describe, it, expect } from 'vitest';
import type { AgentProfile, SpawnTemplate } from '@tierwyn/shared';
import { resolveSuperProfile } from './resolveProfile.js';

function p(over: Partial<AgentProfile> & Pick<AgentProfile, 'id' | 'label'>): AgentProfile {
  const [agentType, model] = over.id.split(':');
  return {
    agentType: agentType ?? 'x',
    model: model ?? 'm',
    description: '',
    vision: false,
    steer: true,
    enabled: true,
    ...over,
  };
}

const neonLow = p({
  id: 'antigravity:gemini-4-neon-low',
  agentType: 'antigravity',
  model: 'gemini-4-neon',
  label: 'Antigravity · Gemini 4 Neon (Low)',
});
const neonMed = p({
  id: 'antigravity:gemini-4-neon-medium',
  agentType: 'antigravity',
  model: 'gemini-4-neon',
  label: 'Antigravity · Gemini 4 Neon (Medium)',
});
const neonHigh = p({
  id: 'antigravity:gemini-4-neon-high',
  agentType: 'antigravity',
  model: 'gemini-4-neon',
  label: 'Antigravity · Gemini 4 Neon (High)',
});
const cursorNeon = p({
  id: 'cursor:gemini-4-neon-medium',
  agentType: 'cursor',
  model: 'gemini-4-neon',
  label: 'Cursor · Gemini 4 Neon (Medium)',
});
const opus = p({
  id: 'claude-code:claude-opus-5.5',
  agentType: 'claude-code',
  model: 'claude-opus-5-5',
  label: 'Claude Code · Opus 5.5',
});
const antigOpusMed = p({
  id: 'antigravity:claude-opus-5-5-medium',
  agentType: 'antigravity',
  model: 'claude-opus-5-5-medium',
  label: 'Antigravity · Claude Opus 5.5 (Medium)',
});
const hydrogenLow = p({
  id: 'antigravity:gemini-4-hydrogen-low',
  agentType: 'antigravity',
  model: 'gemini-4-hydrogen',
  label: 'Antigravity · Gemini 4 Hydrogen (Low)',
});
const hydrogenMed = p({
  id: 'antigravity:gemini-4-hydrogen-medium',
  agentType: 'antigravity',
  model: 'gemini-4-hydrogen',
  label: 'Antigravity · Gemini 4 Hydrogen (Medium)',
});
const hydrogenHigh = p({
  id: 'antigravity:gemini-4-hydrogen-high',
  agentType: 'antigravity',
  model: 'gemini-4-hydrogen',
  label: 'Antigravity · Gemini 4 Hydrogen (High)',
});
const grok45 = p({
  id: 'grok-build:grok-4.5',
  agentType: 'grok-build',
  model: 'grok-4.5',
  label: 'Grok Build · Grok 4.5',
});
const grok46 = p({
  id: 'grok-build:grok-4.6',
  agentType: 'grok-build',
  model: 'grok-4.6',
  label: 'Grok Build · Grok 4.6',
});
const disabled = p({
  id: 'antigravity:gemini-4-neon-disabled',
  agentType: 'antigravity',
  model: 'gemini-4-neon',
  label: 'Antigravity · Gemini 4 Neon (Disabled)',
  enabled: false,
});

const team: SpawnTemplate = {
  name: 'team',
  roles: [{ role: 'Antigravity Gemini 4 Neon', profileId: neonMed.id, when: 'ui' }],
};
const other: SpawnTemplate = {
  name: 'other',
  roles: [{ role: 'Antigravity Gemini 4 Neon', profileId: neonHigh.id, when: 'ui' }],
};

const usable = [neonLow, neonMed, neonHigh, cursorNeon, opus, antigOpusMed];

describe('resolveSuperProfile', () => {
  it('matches an exact catalogue id', () => {
    const r = resolveSuperProfile(neonMed.id, usable, [team]);
    expect(r).toEqual({ ok: true, profile: neonMed, via: 'id' });
  });

  it('resolves a template role name to its profileId', () => {
    const r = resolveSuperProfile('Antigravity Gemini 4 Neon', usable, [team]);
    expect(r).toEqual({ ok: true, profile: neonMed, via: 'role' });
  });

  it('prefers the role in the given templateName over another template', () => {
    const r = resolveSuperProfile(
      'Antigravity Gemini 4 Neon',
      usable,
      [team, other],
      'other',
    );
    expect(r).toEqual({ ok: true, profile: neonHigh, via: 'role' });
  });

  it('best-guesses medium first for a token subset that hits several effort rows', () => {
    const r = resolveSuperProfile('Antigravity Neon', [neonLow, neonMed, neonHigh], []);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.via).toBe('guess');
    expect(r.profile).toEqual(neonMed);
    expect(r.alternatives?.map((c) => c.id)).toEqual([neonHigh.id, neonLow.id]);
  });

  it('best-guesses the top-ranked agent when the same tokens match two agents', () => {
    const r = resolveSuperProfile('Gemini 4 Neon Medium', [neonMed, cursorNeon], []);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.via).toBe('guess');
    expect(r.profile).toEqual(neonMed);
    expect(r.alternatives?.map((c) => c.id)).toEqual([cursorNeon.id]);
  });

  it('"Opus" best-guesses Claude Code over Antigravity Medium', () => {
    const r = resolveSuperProfile('Opus', [opus, antigOpusMed], []);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.via).toBe('guess');
    expect(r.profile).toEqual(opus);
    expect(r.alternatives?.map((c) => c.id)).toEqual([antigOpusMed.id]);
  });

  it('never returns a row that is not in usable', () => {
    const r = resolveSuperProfile(disabled.id, usable, [
      { name: 'x', roles: [{ role: 'Disabled Neon', profileId: disabled.id, when: 'no' }] },
    ]);
    if (r.ok) {
      expect(r.profile.id).not.toBe(disabled.id);
      expect(usable.some((u) => u.id === r.profile.id)).toBe(true);
      expect(r.alternatives?.some((c) => c.id === disabled.id)).toBe(false);
    } else {
      expect(r.candidates.some((c) => c.id === disabled.id)).toBe(false);
    }
  });

  it('returns unknown_profile only when there is zero token/fuzzy overlap', () => {
    const r = resolveSuperProfile('zzzz-no-such-agent', usable, []);
    expect(r).toEqual({ ok: false, code: 'unknown_profile', candidates: [] });
  });

  it('returns unknown_profile for an empty or whitespace query', () => {
    expect(resolveSuperProfile('   ', usable, [])).toEqual({
      ok: false,
      code: 'unknown_profile',
      candidates: [],
    });
  });

  it('resolves Med as a medium effort alias', () => {
    const r = resolveSuperProfile(
      'Antigravity Gemini 4 Hydrogen Med',
      [hydrogenLow, hydrogenMed, hydrogenHigh],
      [],
    );
    expect(r).toEqual({ ok: true, profile: hydrogenMed, via: 'tokens' });
  });

  it('best-guesses medium first for a one-character typo across effort rows', () => {
    const r = resolveSuperProfile(
      'Antigravity Hydrogent',
      [hydrogenLow, hydrogenMed, hydrogenHigh],
      [],
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.via).toBe('guess');
    expect(r.profile).toEqual(hydrogenMed);
    expect(r.alternatives?.map((c) => c.id)).toEqual([hydrogenHigh.id, hydrogenLow.id]);
  });

  it('resolves a typo plus Med shorthand to the medium row', () => {
    const r = resolveSuperProfile(
      'Antigravity Hydrogent Med',
      [hydrogenLow, hydrogenMed, hydrogenHigh],
      [],
    );
    expect(r).toEqual({ ok: true, profile: hydrogenMed, via: 'tokens' });
  });

  it('matches exact version first and falls back to token-overlap best guess when that version is absent', () => {
    const r = resolveSuperProfile('Grok 4.5', [grok45, grok46], []);
    expect(r).toEqual({ ok: true, profile: grok45, via: 'tokens' });
    const guess = resolveSuperProfile('Grok 4.5', [grok46], []);
    expect(guess).toEqual({ ok: true, profile: grok46, via: 'guess', alternatives: [] });
  });

  it('rejects partial-overlap guesses that only share generic effort/modifier words (M-2)', () => {
    expect(resolveSuperProfile('Nonexistent High', usable, [])).toEqual({
      ok: false,
      code: 'unknown_profile',
      candidates: [],
    });
    expect(resolveSuperProfile('TotallyFake Code', usable, [])).toEqual({
      ok: false,
      code: 'unknown_profile',
      candidates: [],
    });
  });
});
