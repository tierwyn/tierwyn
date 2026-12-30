import { describe, it, expect } from 'vitest';
import type { AgentProfile, RemoteHostView } from '@tierwyn/shared';
import {
  agentMatchesQuery,
  bulkSetMatchingModels,
  countMatchingModels,
  draftFromHost,
  driftUnavailableCount,
  firstDriftAgentType,
  hasInvalidRegexTerm,
  hostRunsOnSummary,
  profileMatchesQuery,
  removeUnknownProfile,
  selectionFromDraft,
  splitSearchTerms,
  termMatches,
  type HostSelectionDraft,
} from './hostSelectionDraft.js';

function profile(id: string, agentType: string, model: string, enabled = true): AgentProfile {
  return {
    id,
    agentType,
    model,
    label: id,
    description: '',
    vision: false,
    steer: false,
    enabled,
  };
}

function host(over: Partial<RemoteHostView> = {}): RemoteHostView {
  return {
    id: 'h1',
    name: 'box',
    state: 'connected',
    hello: {},
    allowMcpSecrets: true,
    allowAgentEnvSecrets: false, superAccess: false,
    createdAt: 0,
    ...over,
  };
}

const sonnet = profile('claude-code:sonnet', 'claude-code', 'claude-sonnet-4-6');
const opus = profile('claude-code:opus', 'claude-code', 'claude-opus-4-8');
const gpt5 = profile('codex:gpt-5', 'codex', 'gpt-5');
const o3 = profile('codex:o3', 'codex', 'o3');
const hermes = profile('hermes:pro', 'hermes', 'pro');
const grok = profile('grok-bot:default', 'grok-bot', 'default');

const HELLO: RemoteHostView['hello'] = {
  agents: {
    'claude-code': { installed: true, methods: [], allowed: true, loggedIn: true },
    codex: { installed: true, methods: [], allowed: true, loggedIn: false },
    // Allowed but not on PATH.
    qwen: { installed: false, methods: [], allowed: true },
    // Host owner ran `tierwyn node disallow hermes`.
    hermes: { installed: true, methods: [], allowed: false },
    'grok-bot': { installed: true, methods: [], allowed: true },
  },
  models: {
    'claude-code': ['claude-sonnet-4-6'],
    codex: ['gpt-5'],
  },
};

const CATALOGUE = [sonnet, opus, gpt5, o3, hermes, grok];

describe('draftFromHost', () => {
  it('defaults to Offer everything when selection is null, with unallowed types listed disabled', () => {
    const draft = draftFromHost(host({ hello: HELLO, selection: null }), CATALOGUE);
    expect(draft.mode).toBe('everything');
    const types = draft.agents.map((a) => a.type);
    expect(types).toContain('claude-code');
    expect(types).toContain('hermes');
    expect(types).not.toContain('grok-bot');

    const claude = draft.agents.find((a) => a.type === 'claude-code')!;
    expect(claude.allowed).toBe(true);
    expect(claude.disabled).toBe(false);
    expect(claude.checked).toBe(true);
    expect(claude.status).toBe('ready');
    expect(claude.modelsMode).toBe('all');

    const blocked = draft.agents.find((a) => a.type === 'hermes')!;
    expect(blocked.allowed).toBe(false);
    expect(blocked.disabled).toBe(true);
    expect(blocked.checked).toBe(false);
    expect(blocked.hint).toBe('tierwyn node allow hermes');
    expect(blocked.status).toBe('unallowed');
  });

  it('marks not logged in and not installed from hello', () => {
    const draft = draftFromHost(host({ hello: HELLO, selection: null }), CATALOGUE);
    expect(draft.agents.find((a) => a.type === 'codex')?.status).toBe('not_logged_in');
    expect(draft.agents.find((a) => a.type === 'qwen')?.status).toBe('not_installed');
  });

  it('tags models the host did not report', () => {
    const draft = draftFromHost(host({ hello: HELLO, selection: null }), CATALOGUE);
    const claude = draft.agents.find((a) => a.type === 'claude-code')!;
    expect(claude.profiles.find((p) => p.id === sonnet.id)?.reportedByHost).toBe(true);
    expect(claude.profiles.find((p) => p.id === opus.id)?.reportedByHost).toBe(false);
  });

  it('opens Choose with stored agents and a dangling unknown profile row', () => {
    const draft = draftFromHost(host({
      hello: HELLO,
      selection: { agents: ['codex'], profiles: { codex: ['codex:gpt-5', 'codex:missing'] } },
    }), CATALOGUE);
    expect(draft.mode).toBe('choose');
    expect(draft.agents.find((a) => a.type === 'codex')?.checked).toBe(true);
    expect(draft.agents.find((a) => a.type === 'claude-code')?.checked).toBe(false);
    const codex = draft.agents.find((a) => a.type === 'codex')!;
    expect(codex.modelsMode).toBe('pick');
    expect(codex.profiles.find((p) => p.id === 'codex:missing')).toEqual({
      id: 'codex:missing',
      label: 'codex:missing',
      checked: true,
      reportedByHost: false,
      unknown: true,
    });
  });

  it('lists hub-disabled catalogue rows in Pick models tagged host only', () => {
    const off = profile('codex:gpt-5.1', 'codex', 'gpt-5.1', false);
    const draft = draftFromHost(host({
      hello: HELLO,
      selection: { agents: ['codex'], profiles: { codex: ['codex:gpt-5', 'codex:gpt-5.1'] } },
    }), [...CATALOGUE, off]);
    const codex = draft.agents.find((a) => a.type === 'codex')!;
    expect(codex.modelsMode).toBe('pick');
    expect(codex.profiles.find((p) => p.id === gpt5.id)?.hostOnly).toBeUndefined();
    expect(codex.profiles.find((p) => p.id === off.id)).toEqual({
      id: off.id,
      label: off.label,
      checked: true,
      reportedByHost: false,
      hostOnly: true,
    });
  });

  it('lets a drifted unallowed agent stay checked so the operator can uncheck it', () => {
    const draft = draftFromHost(host({
      hello: HELLO,
      selection: { agents: ['hermes'] },
    }), CATALOGUE);
    const blocked = draft.agents.find((a) => a.type === 'hermes')!;
    expect(blocked.checked).toBe(true);
    expect(blocked.disabled).toBe(false);
    expect(blocked.hint).toBe('tierwyn node allow hermes');
  });
});

describe('selectionFromDraft', () => {
  it('collapses Offer everything to null', () => {
    const draft = draftFromHost(host({ hello: HELLO, selection: { agents: ['codex'] } }), CATALOGUE);
    draft.mode = 'everything';
    expect(selectionFromDraft(draft)).toBeNull();
  });

  it('drops profiles[type] when every model of that type is ticked', () => {
    const draft = draftFromHost(host({ hello: HELLO, selection: { agents: ['codex'] } }), CATALOGUE);
    const codex = draft.agents.find((a) => a.type === 'codex')!;
    codex.modelsMode = 'pick';
    for (const p of codex.profiles) p.checked = true;
    expect(selectionFromDraft(draft)).toEqual({ agents: ['codex'] });
  });

  it('keeps profiles[type] when only some models are ticked', () => {
    const draft = draftFromHost(host({ hello: HELLO, selection: { agents: ['codex'] } }), CATALOGUE);
    const codex = draft.agents.find((a) => a.type === 'codex')!;
    codex.modelsMode = 'pick';
    for (const p of codex.profiles) p.checked = p.id === gpt5.id;
    expect(selectionFromDraft(draft)).toEqual({
      agents: ['codex'],
      profiles: { codex: ['codex:gpt-5'] },
    });
  });

  it('stores agents: [] when Choose has nothing checked', () => {
    const draft: HostSelectionDraft = {
      mode: 'choose',
      agents: draftFromHost(host({ hello: HELLO, selection: null }), CATALOGUE).agents.map((a) => ({
        ...a,
        checked: false,
      })),
    };
    expect(selectionFromDraft(draft)).toEqual({ agents: [] });
  });

  it('keeps profiles[type] when a host-only model is ticked even if every enabled model is ticked', () => {
    const off = profile('codex:gpt-5.1', 'codex', 'gpt-5.1', false);
    const draft = draftFromHost(host({
      hello: HELLO,
      selection: { agents: ['codex'] },
    }), [...CATALOGUE, off]);
    const codex = draft.agents.find((a) => a.type === 'codex')!;
    codex.modelsMode = 'pick';
    for (const p of codex.profiles) p.checked = true;
    expect(selectionFromDraft(draft)).toEqual({
      agents: ['codex'],
      profiles: { codex: expect.arrayContaining([gpt5.id, o3.id, off.id]) },
    });
  });

  it('does not emit unallowed types even if they are still checked in the draft', () => {
    const draft = draftFromHost(host({
      hello: HELLO,
      selection: { agents: ['codex', 'hermes'] },
    }), CATALOGUE);
    expect(selectionFromDraft(draft)).toEqual({ agents: ['codex'] });
  });

  it('omits profiles[type] when Pick has nothing ticked (empty pick is All, not zero models)', () => {
    const draft = draftFromHost(host({ hello: HELLO, selection: { agents: ['codex'] } }), CATALOGUE);
    const codex = draft.agents.find((a) => a.type === 'codex')!;
    codex.modelsMode = 'pick';
    for (const p of codex.profiles) p.checked = false;
    expect(selectionFromDraft(draft)).toEqual({ agents: ['codex'] });
  });

  it('omits profiles[type] when Pick has no catalogue rows', () => {
    const draft = draftFromHost(
      host({ hello: HELLO, selection: { agents: ['codex'] } }),
      CATALOGUE.filter((p) => p.agentType !== 'codex'),
    );
    const codex = draft.agents.find((a) => a.type === 'codex')!;
    codex.modelsMode = 'pick';
    expect(codex.profiles).toEqual([]);
    expect(selectionFromDraft(draft)).toEqual({ agents: ['codex'] });
  });
});

describe('removeUnknownProfile', () => {
  it('drops a dangling profile id and collapses an emptied pick list', () => {
    expect(removeUnknownProfile(
      { agents: ['codex'], profiles: { codex: ['codex:missing'] } },
      'codex:missing',
    )).toEqual({ agents: ['codex'] });
  });

  it('returns null when there is no selection', () => {
    expect(removeUnknownProfile(null, 'codex:missing')).toBeNull();
  });
});

describe('hostRunsOnSummary', () => {
  it('counts offered agents and models, and unavailable rows', () => {
    const h = host({
      hello: HELLO,
      selection: { agents: ['claude-code', 'codex'] },
    });
    const s = hostRunsOnSummary(h, CATALOGUE);
    expect(s.agents).toBe(2);
    expect(s.models).toBe(4); // sonnet, opus, gpt5, o3
    expect(s.unavailable).toBeGreaterThanOrEqual(1);
    expect(s.text).toMatch(/2 agents · 4 models offered · \d+ unavailable/);
  });

  it('omits the unavailable clause when everything offered is ready', () => {
    const h = host({
      hello: {
        agents: {
          'claude-code': { installed: true, methods: [], allowed: true, loggedIn: true },
        },
        models: { 'claude-code': ['claude-sonnet-4-6', 'claude-opus-4-8'] },
      },
      selection: { agents: ['claude-code'] },
    });
    const s = hostRunsOnSummary(h, [sonnet, opus]);
    expect(s).toEqual({
      agents: 1,
      models: 2,
      unavailable: 0,
      text: '1 agent · 2 models offered',
    });
  });

  it('does not count loggedIn false as unavailable', () => {
    const h = host({
      hello: {
        agents: {
          'claude-code': { installed: true, methods: [], allowed: true, loggedIn: true },
          codex: { installed: true, methods: [], allowed: true, loggedIn: false },
        },
        models: {
          'claude-code': ['claude-sonnet-4-6', 'claude-opus-4-8'],
          codex: ['gpt-5', 'o3'],
        },
      },
      selection: { agents: ['claude-code', 'codex'] },
    });
    const s = hostRunsOnSummary(h, [sonnet, opus, gpt5, o3]);
    expect(s.unavailable).toBe(0);
    expect(s.text).toBe('2 agents · 4 models offered');
  });
});

describe('drift helpers', () => {
  it('counts drift issues and names the first affected agent', () => {
    const drift = [
      { code: 'agent_not_logged_in' as const, agentType: 'codex', hard: false },
      { code: 'unknown_profile' as const, agentType: 'codex', profileId: 'codex:missing', hard: true },
    ];
    expect(driftUnavailableCount(drift)).toBe(2);
    expect(firstDriftAgentType(drift)).toBe('codex');
    expect(driftUnavailableCount(undefined)).toBe(0);
  });
});

describe('regex search and bulk include/exclude helpers', () => {
  it('splits multi-term queries preserving double-quoted phrases', () => {
    expect(splitSearchTerms('claude "gpt 5" ^o3$')).toEqual(['claude', 'gpt 5', '^o3$']);
    expect(splitSearchTerms('   ')).toEqual([]);
  });

  it('matches regex terms and gracefully falls back to literal substring on invalid regex', () => {
    expect(termMatches('claude-sonnet-4-6', 'sonnet|opus')).toBe(true);
    expect(termMatches('codex:gpt-5', '^codex:gpt')).toBe(true);
    expect(termMatches('model [beta]', '[beta')).toBe(true);
    expect(termMatches('model alpha', '[beta')).toBe(false);
    expect(hasInvalidRegexTerm('sonnet|opus')).toBe(false);
    expect(hasInvalidRegexTerm('sonnet [unclosed')).toBe(true);
  });

  it('matches profiles and agents across multi-term regex queries', () => {
    const draft = draftFromHost(host({ hello: HELLO, selection: { agents: ['claude-code', 'codex', 'qwen'] } }), CATALOGUE);
    const claude = draft.agents.find((a) => a.type === 'claude-code')!;
    const codex = draft.agents.find((a) => a.type === 'codex')!;
    const qwen = draft.agents.find((a) => a.type === 'qwen')!;

    expect(profileMatchesQuery(claude.profiles[0], claude, 'claude sonnet')).toBe(true);
    expect(profileMatchesQuery(claude.profiles[1], claude, 'claude sonnet')).toBe(false);
    expect(agentMatchesQuery(claude, 'sonnet|gpt-5')).toBe(true);
    expect(agentMatchesQuery(codex, 'sonnet|gpt-5')).toBe(true);
    expect(agentMatchesQuery(qwen, 'sonnet|gpt-5')).toBe(false);
    expect(agentMatchesQuery(qwen, '^qw')).toBe(true);
  });

  it('counts matching models across allowed agents respecting all vs pick and hostOnly', () => {
    const off = profile('codex:gpt-5.1', 'codex', 'gpt-5.1', false);
    const draft = draftFromHost(host({
      hello: HELLO,
      selection: { agents: ['claude-code', 'codex'] },
    }), [...CATALOGUE, off]);

    // All matching models across allowed agents: claude (2 enabled) + codex (2 enabled + 1 hostOnly) = 5 total, 4 included, 1 excluded (hostOnly)
    // hermes is unallowed so ignored.
    expect(countMatchingModels(draft, '')).toEqual({ total: 5, included: 4, excluded: 1 });
    expect(countMatchingModels(draft, 'gpt-5\\.1')).toEqual({ total: 1, included: 0, excluded: 1 });
    expect(countMatchingModels(draft, 'sonnet|o3')).toEqual({ total: 2, included: 2, excluded: 0 });
  });

  it('bulkSetMatchingModels excludes matching models by switching all-mode agents to pick', () => {
    const draft = draftFromHost(host({
      hello: HELLO,
      selection: { agents: ['claude-code', 'codex'] },
    }), CATALOGUE);

    // Simulate stale unchecked profile while in 'all' mode to verify 'all' seeds from !hostOnly
    const claude = draft.agents.find((a) => a.type === 'claude-code')!;
    claude.profiles.find((p) => p.id === sonnet.id)!.checked = false;

    const next = bulkSetMatchingModels(draft, 'opus|o3', false);
    const nextClaude = next.agents.find((a) => a.type === 'claude-code')!;
    const nextCodex = next.agents.find((a) => a.type === 'codex')!;

    expect(nextClaude.checked).toBe(true);
    expect(nextClaude.modelsMode).toBe('pick');
    expect(nextClaude.profiles.find((p) => p.id === sonnet.id)?.checked).toBe(true);
    expect(nextClaude.profiles.find((p) => p.id === opus.id)?.checked).toBe(false);

    expect(nextCodex.checked).toBe(true);
    expect(nextCodex.modelsMode).toBe('pick');
    expect(nextCodex.profiles.find((p) => p.id === gpt5.id)?.checked).toBe(true);
    expect(nextCodex.profiles.find((p) => p.id === o3.id)?.checked).toBe(false);

    expect(selectionFromDraft(next)).toEqual({
      agents: ['claude-code', 'codex'],
      profiles: {
        'claude-code': ['claude-code:sonnet'],
        codex: ['codex:gpt-5'],
      },
    });
  });

  it('bulkSetMatchingModels unchecks an agent when excluding leaves zero models checked', () => {
    const draft = draftFromHost(host({
      hello: HELLO,
      selection: { agents: ['claude-code', 'codex'] },
    }), CATALOGUE);

    const next = bulkSetMatchingModels(draft, '^codex:', false);
    expect(next.agents.find((a) => a.type === 'codex')?.checked).toBe(false);
    expect(selectionFromDraft(next)).toEqual({ agents: ['claude-code'] });
  });

  it('bulkSetMatchingModels includes matching models on unchecked allowed agents and enables hostOnly models', () => {
    const off = profile('codex:gpt-5.1', 'codex', 'gpt-5.1', false);
    const draft = draftFromHost(host({
      hello: HELLO,
      selection: { agents: [] },
    }), [...CATALOGUE, off]);

    const next = bulkSetMatchingModels(draft, 'sonnet|gpt-5\\.1|hermes', true);
    const nextClaude = next.agents.find((a) => a.type === 'claude-code')!;
    const nextCodex = next.agents.find((a) => a.type === 'codex')!;
    const nextHermes = next.agents.find((a) => a.type === 'hermes')!;

    expect(nextClaude.checked).toBe(true);
    expect(nextClaude.modelsMode).toBe('pick');
    expect(nextClaude.profiles.filter((p) => p.checked).map((p) => p.id)).toEqual(['claude-code:sonnet']);

    expect(nextCodex.checked).toBe(true);
    expect(nextCodex.modelsMode).toBe('pick');
    expect(nextCodex.profiles.filter((p) => p.checked).map((p) => p.id)).toEqual(['codex:gpt-5.1']);

    // Unallowed agent remains unchecked and disabled
    expect(nextHermes.checked).toBe(false);
    expect(nextHermes.disabled).toBe(true);

    expect(selectionFromDraft(next)).toEqual({
      agents: ['claude-code', 'codex'],
      profiles: {
        'claude-code': ['claude-code:sonnet'],
        codex: ['codex:gpt-5.1'],
      },
    });
  });
});
