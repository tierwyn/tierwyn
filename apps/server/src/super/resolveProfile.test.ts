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

  it('is ambiguous for a token subset that hits several effort rows, medium first', () => {
    const r = resolveSuperProfile('Antigravity Neon', [neonLow, neonMed, neonHigh], []);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.code).toBe('ambiguous_profile');
    expect(r.candidates.map((c) => c.id)).toEqual([
      neonMed.id,
      neonHigh.id,
      neonLow.id,
    ]);
  });

  it('is ambiguous when the same tokens match two agents', () => {
    const r = resolveSuperProfile('Gemini 4 Neon Medium', [neonMed, cursorNeon], []);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.code).toBe('ambiguous_profile');
    expect(r.candidates.map((c) => c.id).sort()).toEqual([cursorNeon.id, neonMed.id].sort());
  });

  it('"Opus" prefers Claude Code over Antigravity Medium', () => {
    const r = resolveSuperProfile('Opus', [opus, antigOpusMed], []);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.code).toBe('ambiguous_profile');
    expect(r.candidates[0]?.id).toBe(opus.id);
    expect(r.candidates.map((c) => c.id)).toEqual([opus.id, antigOpusMed.id]);
  });

  it('never returns a row that is not in usable', () => {
    const r = resolveSuperProfile(disabled.id, usable, [
      { name: 'x', roles: [{ role: 'Disabled Neon', profileId: disabled.id, when: 'no' }] },
    ]);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.candidates.some((c) => c.id === disabled.id)).toBe(false);
  });

  it('returns unknown_profile with at most 10 overlap candidates', () => {
    const r = resolveSuperProfile('zzzz-no-such-agent', usable, []);
    expect(r).toMatchObject({ ok: false, code: 'unknown_profile' });
    if (r.ok) return;
    expect(r.candidates.length).toBeLessThanOrEqual(10);
  });

  it('resolves Med as a medium effort alias', () => {
    const r = resolveSuperProfile(
      'Antigravity Gemini 4 Hydrogen Med',
      [hydrogenLow, hydrogenMed, hydrogenHigh],
      [],
    );
    expect(r).toEqual({ ok: true, profile: hydrogenMed, via: 'tokens' });
  });

  it('is ambiguous for a one-character typo, medium first', () => {
    const r = resolveSuperProfile(
      'Antigravity Hydrogent',
      [hydrogenLow, hydrogenMed, hydrogenHigh],
      [],
    );
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.code).toBe('ambiguous_profile');
    expect(r.candidates.map((c) => c.id)).toEqual([
      hydrogenMed.id,
      hydrogenHigh.id,
      hydrogenLow.id,
    ]);
  });

  it('resolves a typo plus Med shorthand to the medium row', () => {
    const r = resolveSuperProfile(
      'Antigravity Hydrogent Med',
      [hydrogenLow, hydrogenMed, hydrogenHigh],
      [],
    );
    expect(r).toEqual({ ok: true, profile: hydrogenMed, via: 'tokens' });
  });

  it('does not fuzzy-match version numbers across Grok 4.5 and 4.6', () => {
    const r = resolveSuperProfile('Grok 4.5', [grok45, grok46], []);
    expect(r).toEqual({ ok: true, profile: grok45, via: 'tokens' });
    const miss = resolveSuperProfile('Grok 4.5', [grok46], []);
    expect(miss.ok).toBe(false);
    if (miss.ok) return;
    expect(miss.code).toBe('unknown_profile');
    expect(miss.candidates.some((c) => c.id === grok46.id)).toBe(true);
  });
});
