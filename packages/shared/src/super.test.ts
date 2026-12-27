import { describe, it, expect } from 'vitest';
import {
  SUPER_SETTINGS_DEFAULTS,
  sanitiseSuperSettings,
  sanitiseSuperGlobal,
  superAgentAllowed,
  SUPER_ADAPTERS,
  SUPER_OTHER_AGENTS_CONFIRM,
  SUPER_WORKSPACE_WIPE,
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
    expect(SUPER_SETTINGS_DEFAULTS.idleResetMinutes).toBe(60);
    expect(SUPER_SETTINGS_DEFAULTS.tailMessages).toBe(6);
    expect(SUPER_SETTINGS_DEFAULTS.autoApproveWorkRequests).toBe(false);
  });
});

describe('sanitiseSuperSettings', () => {
  it('replaces invalid integers with defaults and clamps idleResetMinutes/tailMessages', () => {
    expect(sanitiseSuperSettings({ limits: { maxOpenRequests: -3, quotaFloorPct: 300 } }).limits.maxOpenRequests).toBe(5);
    expect(sanitiseSuperSettings({ limits: { quotaFloorPct: 300 } }).limits.quotaFloorPct).toBe(85);
    expect(sanitiseSuperSettings({ idleResetMinutes: -1, tailMessages: 25 })).toMatchObject({
      idleResetMinutes: 0,
      tailMessages: 20,
    });
    expect(sanitiseSuperSettings({ idleResetMinutes: 2000, tailMessages: -1 })).toMatchObject({
      idleResetMinutes: 1440,
      tailMessages: 0,
    });
    expect(sanitiseSuperSettings({ idleResetMinutes: NaN, tailMessages: 'bad' })).toMatchObject({
      idleResetMinutes: 60,
      tailMessages: 6,
    });
  });

  it('keeps stuckTimeoutHours 0, idleResetMinutes 0, and tailMessages 0', () => {
    expect(sanitiseSuperSettings({ stuckTimeoutHours: 0 }).stuckTimeoutHours).toBe(0);
    expect(sanitiseSuperSettings({ idleResetMinutes: 0 }).idleResetMinutes).toBe(0);
    expect(sanitiseSuperSettings({ tailMessages: 0 }).tailMessages).toBe(0);
    expect(sanitiseSuperSettings({ idleResetMinutes: 1440, tailMessages: 20 })).toMatchObject({
      idleResetMinutes: 1440,
      tailMessages: 20,
    });
  });

  it('trims masks, drops empty and non-strings', () => {
    expect(sanitiseSuperSettings({ masks: ['  *.p12 ', '', 42] }).masks).toEqual(['*.p12']);
  });

  it('returns defaults for null', () => {
    expect(sanitiseSuperSettings(null)).toEqual(SUPER_SETTINGS_DEFAULTS);
  });

  it('sanitises jevNoteCheck as a strict boolean defaulting to false', () => {
    expect(sanitiseSuperSettings({ jevNoteCheck: true }).jevNoteCheck).toBe(true);
    expect(sanitiseSuperSettings({ jevNoteCheck: 'yes' }).jevNoteCheck).toBe(false);
    expect(sanitiseSuperSettings({}).jevNoteCheck).toBe(false);
  });

  it('sanitises autoApproveWorkRequests as a strict boolean defaulting to false', () => {
    expect(sanitiseSuperSettings({ autoApproveWorkRequests: true }).autoApproveWorkRequests).toBe(true);
    expect(sanitiseSuperSettings({ autoApproveWorkRequests: false }).autoApproveWorkRequests).toBe(false);
    expect(sanitiseSuperSettings({ autoApproveWorkRequests: 'yes' }).autoApproveWorkRequests).toBe(false);
    expect(sanitiseSuperSettings({}).autoApproveWorkRequests).toBe(false);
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

describe('Phase 5: super global & SUPER_ADAPTERS', () => {
  it('sanitiseSuperGlobal keeps allowOtherAgents and ackAt', () => {
    expect(sanitiseSuperGlobal({ allowOtherAgents: true, ackAt: 5 })).toMatchObject({
      allowOtherAgents: true,
      ackAt: 5,
    });
    expect(sanitiseSuperGlobal({ allowOtherAgents: 'yes', ackAt: 'x' })).toMatchObject({
      allowOtherAgents: false,
      ackAt: null,
    });
    expect(sanitiseSuperGlobal({ ackAt: NaN })).toMatchObject({ ackAt: null });
    expect(sanitiseSuperGlobal({ ackAt: Infinity })).toMatchObject({ ackAt: null });
    expect(sanitiseSuperGlobal(null)).toEqual({
      killSwitch: false,
      allowOtherAgents: false,
      ackAt: null,
      defaultCreated: false,
    });
  });

  it('superAgentAllowed: claude always, codex only when toggled, unknown never', () => {
    expect(superAgentAllowed('claude-code', { allowOtherAgents: false })).toBe(true);
    expect(superAgentAllowed('codex', { allowOtherAgents: false })).toBe(false);
    expect(superAgentAllowed('codex', { allowOtherAgents: true })).toBe(true);
    expect(superAgentAllowed('pi', { allowOtherAgents: true })).toBe(false);
    expect(superAgentAllowed('toString', { allowOtherAgents: true })).toBe(false);
    expect(superAgentAllowed(undefined, { allowOtherAgents: true })).toBe(false);
  });

  it('every credFile lives inside one of its row homeDirs', () => {
    for (const spec of Object.values(SUPER_ADAPTERS)) {
      for (const f of spec.credFiles) {
        expect(spec.homeDirs.some((d) => f.startsWith(d + '/'))).toBe(true);
      }
    }
  });

  it('exports confirm phrase and workspace wipe list', () => {
    expect(SUPER_OTHER_AGENTS_CONFIRM).toBe('allow other super agents');
    expect(SUPER_WORKSPACE_WIPE).toContain('.codex');
    expect(SUPER_WORKSPACE_WIPE).toContain('.agents');
    expect(SUPER_WORKSPACE_WIPE).toContain('.mcp.json');
    expect(SUPER_WORKSPACE_WIPE).toContain('AGENTS.md');
    expect(SUPER_WORKSPACE_WIPE).toContain('AGENTS.override.md');
    expect(SUPER_WORKSPACE_WIPE).toContain('CLAUDE.local.md');
  });
});
