import { describe, it, expect } from 'vitest';
import {
  SUPER_SETTINGS_DEFAULTS,
  sanitiseSuperSettings,
  matchesSuperMask,
  DEFAULT_SUPER_MASKS,
  SUPER_ALWAYS_MASKS,
} from './super.js';

describe('SUPER_SETTINGS_DEFAULTS', () => {
  it('has plan defaults 5/2/5/10/85, 6h stuck, 24h TTL', () => {
    expect(SUPER_SETTINGS_DEFAULTS.limits).toEqual({
      maxOpenRequests: 5,
      maxOpenPerProject: 2,
      maxProjectsPerCard: 5,
      maxSelfProposedPerDay: 10,
      quotaFloorPct: 85,
    });
    expect(SUPER_SETTINGS_DEFAULTS.stuckTimeoutHours).toBe(6);
    expect(SUPER_SETTINGS_DEFAULTS.cardTtlHours).toBe(24);
  });
});

describe('sanitiseSuperSettings', () => {
  it('replaces invalid integers with defaults', () => {
    expect(sanitiseSuperSettings({ limits: { maxOpenRequests: -3, quotaFloorPct: 300 } }).limits.maxOpenRequests).toBe(5);
    expect(sanitiseSuperSettings({ limits: { quotaFloorPct: 300 } }).limits.quotaFloorPct).toBe(85);
  });

  it('keeps stuckTimeoutHours 0 as never', () => {
    expect(sanitiseSuperSettings({ stuckTimeoutHours: 0 }).stuckTimeoutHours).toBe(0);
  });

  it('trims masks, drops empty and non-strings', () => {
    expect(sanitiseSuperSettings({ masks: ['  *.p12 ', '', 42] }).masks).toEqual(['*.p12']);
  });

  it('returns defaults for null', () => {
    expect(sanitiseSuperSettings(null)).toEqual(SUPER_SETTINGS_DEFAULTS);
  });
});

describe('matchesSuperMask', () => {
  const masks = [...DEFAULT_SUPER_MASKS, ...SUPER_ALWAYS_MASKS];

  it('matches default and always-masked paths', () => {
    for (const p of [
      '.env',
      'a/.env.local',
      'k/server.pem',
      'x.key',
      'home/.ssh/id_ed25519',
      'data/prod.db',
      'data/x/y.txt',
      'sub/data/z',
      'foo.db',
      '.git/config',
    ]) {
      expect(matchesSuperMask(p, masks), p).toBe(true);
    }
  });

  it('does not match similar but unmasked names', () => {
    for (const p of ['src/env.ts', 'database.ts', 'docs/keys.md', 'metadata/x', '.gitignore']) {
      expect(matchesSuperMask(p, DEFAULT_SUPER_MASKS), p).toBe(false);
    }
  });
});
