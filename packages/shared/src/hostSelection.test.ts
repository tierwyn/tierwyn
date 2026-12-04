import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  hostAgentAllowed,
  hostOffersAgent,
  hostOffersProfile,
  parseHostSelection,
  profileAvailableOnHost,
  profileEnabledForHost,
  reconcileHostSelection,
} from './node.js';
import type { HostAgentSelection, NodeAgentInfo, NodeHello, SelectionIssue } from './node.js';

// parseHostSelection reports unusable input via console.warn (D7). Capture it so the run stays clean
// and so tests can assert whether a path warns.
beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
});

/** New-protocol node: sends `allowed` (node.json `allowedAgents`). */
const NEW_HELLO: Partial<NodeHello> = {
  agents: {
    'claude-code': { installed: true, methods: [], allowed: true },
    codex: { installed: true, methods: [], allowed: true },
    // Allowed by node.json, but the CLI is not on PATH.
    cursor: { installed: false, methods: [], allowed: true },
    // The host owner ran `tierwyn node disallow hermes`.
    hermes: { installed: true, methods: [], allowed: false },
    'grok-bot': { installed: true, methods: [], allowed: true },
  },
  models: {},
};

/** Old node: no `allowed` field; `installed` is the only signal. */
const OLD_HELLO: Partial<NodeHello> = {
  agents: {
    'claude-code': { installed: true, methods: [] },
    hermes: { installed: false, methods: [] },
  },
  models: {},
};

describe('parseHostSelection', () => {
  it('returns null when nothing is stored', () => {
    expect(parseHostSelection(null)).toBeNull();
    expect(parseHostSelection(undefined)).toBeNull();
    expect(parseHostSelection('null')).toBeNull();
    expect(console.warn).not.toHaveBeenCalled();
  });

  it('returns null and warns on malformed JSON instead of throwing', () => {
    expect(parseHostSelection('{"agents":[')).toBeNull();
    expect(console.warn).toHaveBeenCalledTimes(1);
  });

  it('returns null and warns when the JSON is not an object', () => {
    expect(parseHostSelection('[]')).toBeNull();
    expect(parseHostSelection('"codex"')).toBeNull();
    expect(console.warn).toHaveBeenCalledTimes(2);
  });

  it('keeps only agents and profiles; unknown keys are dropped without a warning', () => {
    expect(
      parseHostSelection('{"agents":["codex"],"profiles":{"codex":["codex:gpt-5"]},"future":1,"_rev":3}'),
    ).toEqual({ agents: ['codex'], profiles: { codex: ['codex:gpt-5'] } });
    expect(console.warn).not.toHaveBeenCalled();
  });

  it('drops non-string entries from the agents and profiles arrays', () => {
    expect(
      parseHostSelection('{"agents":["codex",7,null],"profiles":{"codex":["codex:gpt-5",false],"pi":17}}'),
    ).toEqual({ agents: ['codex'], profiles: { codex: ['codex:gpt-5'] } });
  });

  it('drops fields of the wrong type', () => {
    expect(parseHostSelection('{"agents":"codex","profiles":["codex"]}')).toEqual({});
  });

  it('preserves an empty agents list: it means nothing is offered, not everything', () => {
    expect(parseHostSelection('{"agents":[]}')).toEqual({ agents: [] });
  });

  it('sanitizes an already-parsed object the same way (request-body path)', () => {
    expect(
      parseHostSelection({ agents: ['codex', 1], profiles: { codex: ['codex:gpt-5', 3] }, extra: true }),
    ).toEqual({ agents: ['codex'], profiles: { codex: ['codex:gpt-5'] } });
    expect(console.warn).not.toHaveBeenCalled();
  });
});

describe('hostAgentAllowed', () => {
  it('is false when the host reports nothing for the agent', () => {
    expect(hostAgentAllowed(undefined)).toBe(false);
  });

  it('uses allowed when the node sends it, whatever installed says', () => {
    expect(hostAgentAllowed({ installed: true, methods: [], allowed: true })).toBe(true);
    // Allowed by node.json but the CLI is not on PATH: still allowed (a save-time warning, not a 400).
    expect(hostAgentAllowed({ installed: false, methods: [], allowed: true })).toBe(true);
    // `tierwyn node disallow` beats an installed CLI.
    expect(hostAgentAllowed({ installed: true, methods: [], allowed: false })).toBe(false);
    expect(hostAgentAllowed({ installed: false, methods: [], allowed: false })).toBe(false);
  });

  it('falls back to installed on old nodes that do not send allowed', () => {
    expect(hostAgentAllowed({ installed: true, methods: [] })).toBe(true);
    expect(hostAgentAllowed({ installed: false, methods: [] })).toBe(false);
  });
});

describe('hostOffersAgent', () => {
  it('never offers grok-bot, even when allowed and selected', () => {
    expect(hostOffersAgent('grok-bot', NEW_HELLO, { agents: ['grok-bot'] })).toBe(false);
    expect(hostOffersAgent('grok-bot', NEW_HELLO, null)).toBe(false);
  });

  it('is false for an agent the host does not allow, even when selected', () => {
    expect(hostOffersAgent('hermes', NEW_HELLO, { agents: ['hermes'] })).toBe(false);
    expect(hostOffersAgent('nope', NEW_HELLO, { agents: ['nope'] })).toBe(false);
  });

  it('is true for an allowed agent when there is no selection', () => {
    expect(hostOffersAgent('codex', NEW_HELLO, null)).toBe(true);
  });

  it('is false when the selection omits the agent type', () => {
    expect(hostOffersAgent('codex', NEW_HELLO, { agents: ['claude-code'] })).toBe(false);
  });

  it('is true when the selection names the agent type', () => {
    expect(hostOffersAgent('codex', NEW_HELLO, { agents: ['codex', 'claude-code'] })).toBe(true);
  });

  it('is true for every allowed agent when the selection has no agents key', () => {
    expect(hostOffersAgent('codex', NEW_HELLO, { profiles: { codex: ['codex:gpt-5'] } })).toBe(true);
    expect(hostOffersAgent('claude-code', NEW_HELLO, {})).toBe(true);
  });

  it('offers nothing when the selection has an empty agents list', () => {
    expect(hostOffersAgent('codex', NEW_HELLO, { agents: [] })).toBe(false);
  });

  it('treats installed as allowed on old nodes', () => {
    expect(hostOffersAgent('claude-code', OLD_HELLO, null)).toBe(true);
    expect(hostOffersAgent('hermes', OLD_HELLO, null)).toBe(false);
    expect(hostOffersAgent('claude-code', OLD_HELLO, { agents: ['claude-code'] })).toBe(true);
  });
});

describe('hostOffersProfile', () => {
  const codex5 = { id: 'codex:gpt-5', agentType: 'codex' };
  const codexO3 = { id: 'codex:o3', agentType: 'codex' };
  const sonnet = { id: 'claude-code:sonnet', agentType: 'claude-code' };
  const hermesPro = { id: 'hermes:pro', agentType: 'hermes' };

  it('is true with no selection', () => {
    expect(hostOffersProfile(codex5, NEW_HELLO, null)).toBe(true);
    expect(hostOffersProfile(sonnet, NEW_HELLO, null)).toBe(true);
  });

  it('honours the agents list', () => {
    expect(hostOffersProfile(codex5, NEW_HELLO, { agents: ['codex'] })).toBe(true);
    expect(hostOffersProfile(sonnet, NEW_HELLO, { agents: ['codex'] })).toBe(false);
  });

  it('honours profiles[type]', () => {
    const sel = { agents: ['codex'], profiles: { codex: ['codex:gpt-5'] } };
    expect(hostOffersProfile(codex5, NEW_HELLO, sel)).toBe(true);
    expect(hostOffersProfile(codexO3, NEW_HELLO, sel)).toBe(false);
  });

  it('treats a missing profiles key as every profile of that type', () => {
    expect(hostOffersProfile(codex5, NEW_HELLO, { agents: ['codex'] })).toBe(true);
    expect(hostOffersProfile(codexO3, NEW_HELLO, { agents: ['codex'] })).toBe(true);
    // A profiles entry for another agent does not restrict this one.
    expect(hostOffersProfile(codex5, NEW_HELLO, { profiles: { 'claude-code': ['claude-code:sonnet'] } })).toBe(true);
  });

  it('offers nothing for an agent whose profiles entry is empty', () => {
    expect(hostOffersProfile(codex5, NEW_HELLO, { profiles: { codex: [] } })).toBe(false);
  });

  it('is false for an agent the host does not allow, even if profiles names it', () => {
    expect(hostOffersProfile(hermesPro, NEW_HELLO, { agents: ['hermes'], profiles: { hermes: ['hermes:pro'] } })).toBe(false);
  });

  it('is false for grok-bot profiles', () => {
    expect(hostOffersProfile({ id: 'grok-bot:default', agentType: 'grok-bot' }, NEW_HELLO, null)).toBe(false);
  });

  it('still offers an allowed agent whose CLI is missing: install state is drift, not selection', () => {
    expect(hostOffersProfile({ id: 'cursor:x', agentType: 'cursor' }, NEW_HELLO, { agents: ['cursor'] })).toBe(true);
  });
});

describe('profileEnabledForHost (Phase B: host-only enable, D9 option B)', () => {
  // A hub catalogue seed row the operator switched off hub-wide (fresh installs seed every agent disabled).
  const OFF_GPT5 = { id: 'codex:gpt-5', agentType: 'codex', enabled: false };
  const OFF_O3 = { id: 'codex:o3', agentType: 'codex', enabled: false };
  const host = (selection: HostAgentSelection | null | undefined, hello: Partial<NodeHello> = NEW_HELLO) => ({ selection, hello });

  it('an enabled profile is enabled with no host, a null selection, and even when the host deselects it', () => {
    // Enablement is catalogue-level. Deselection is availability's job (not_selected_for_host),
    // so it must keep its precise reason instead of collapsing into "disabled".
    const ON = { id: 'claude-code:sonnet', agentType: 'claude-code', enabled: true };
    expect(profileEnabledForHost(ON)).toBe(true);
    expect(profileEnabledForHost(ON, host(null))).toBe(true);
    expect(profileEnabledForHost(ON, host({ agents: [] }))).toBe(true);
  });

  it('a disabled profile stays disabled with no host, no selection, or an empty selection', () => {
    expect(profileEnabledForHost(OFF_GPT5)).toBe(false);
    expect(profileEnabledForHost(OFF_GPT5, host(undefined))).toBe(false);
    expect(profileEnabledForHost(OFF_GPT5, host(null))).toBe(false);
    expect(profileEnabledForHost(OFF_GPT5, host({}))).toBe(false);
  });

  it('"All models" (agents named, no profiles[type] key) never enables a disabled row', () => {
    // Otherwise every disabled seed row of a selected agent would light up.
    expect(profileEnabledForHost(OFF_GPT5, host({ agents: ['codex'] }))).toBe(false);
    expect(profileEnabledForHost(OFF_GPT5, host({ agents: ['codex'], profiles: {} }))).toBe(false);
    expect(profileEnabledForHost(OFF_GPT5, host({ agents: ['codex'], profiles: { 'claude-code': ['claude-code:sonnet'] } }))).toBe(false);
  });

  it('an explicit profiles[type] entry enables a disabled row the host offers', () => {
    expect(profileEnabledForHost(OFF_GPT5, host({ agents: ['codex'], profiles: { codex: ['codex:gpt-5'] } }))).toBe(true);
    // `agents` omitted = every type the host allows, so the profiles key alone is enough.
    expect(profileEnabledForHost(OFF_GPT5, host({ profiles: { codex: ['codex:gpt-5'] } }))).toBe(true);
  });

  it('enables only the named ids: a sibling disabled row of the same type stays off', () => {
    const sel = { agents: ['codex'], profiles: { codex: ['codex:gpt-5'] } };
    expect(profileEnabledForHost(OFF_O3, host(sel))).toBe(false);
  });

  it('does not enable a disabled row the selection names but the host does not offer', () => {
    // Agent type left out of `agents` (orphan profiles key).
    expect(profileEnabledForHost(OFF_GPT5, host({ agents: ['claude-code'], profiles: { codex: ['codex:gpt-5'] } }))).toBe(false);
    // Node-side allow-list says no.
    const disallowed = { agents: { codex: { installed: true, methods: [], allowed: false } } };
    expect(profileEnabledForHost(OFF_GPT5, host({ profiles: { codex: ['codex:gpt-5'] } }, disallowed))).toBe(false);
    // Old node: no `allowed`, and the CLI is not installed.
    const oldNodeMissingCli = { agents: { codex: { installed: false, methods: [] } } };
    expect(profileEnabledForHost(OFF_GPT5, host({ profiles: { codex: ['codex:gpt-5'] } }, oldNodeMissingCli))).toBe(false);
  });

  it('grok-bot is never remote: naming it enables nothing', () => {
    const sel = { agents: ['grok-bot'], profiles: { 'grok-bot': ['grok-bot:default'] } };
    expect(profileEnabledForHost({ id: 'grok-bot:default', agentType: 'grok-bot', enabled: false }, host(sel))).toBe(false);
  });

  it('install / login / model drift do not affect enablement (availability reports those)', () => {
    const drift = {
      agents: { codex: { installed: false, methods: [], allowed: true, loggedIn: false } },
      models: { codex: ['o3'] },
    };
    expect(profileEnabledForHost(OFF_GPT5, host({ profiles: { codex: ['codex:gpt-5'] } }, drift))).toBe(true);
  });
});

const SONNET = { id: 'claude-code:sonnet', agentType: 'claude-code', model: 'sonnet' };
const GPT5 = { id: 'codex:gpt-5', agentType: 'codex', model: 'gpt-5' };
const O3 = { id: 'codex:o3', agentType: 'codex', model: 'o3' };
const GROK = { id: 'grok-bot:default', agentType: 'grok-bot', model: 'default' };

function ready(info: Partial<NodeAgentInfo> = {}): NodeAgentInfo {
  return { installed: true, methods: [], allowed: true, loggedIn: true, ...info };
}

function connected(over: {
  state?: 'connected' | 'disconnected' | 'pending';
  agents?: Record<string, NodeAgentInfo>;
  models?: Record<string, string[]>;
  selection?: HostAgentSelection | null;
} = {}) {
  return {
    state: over.state ?? ('connected' as const),
    hello: {
      agents: over.agents ?? {
        'claude-code': ready(),
        codex: ready(),
      },
      models: over.models ?? {
        'claude-code': ['sonnet'],
        codex: ['gpt-5', 'o3'],
      },
    },
    selection: over.selection,
  };
}

describe('profileAvailableOnHost (D6 order + selection)', () => {
  it('agent_not_remote beats every later reason (including disconnected and not selected)', () => {
    expect(profileAvailableOnHost(GROK, connected({
      state: 'disconnected',
      selection: { agents: ['codex'] },
      agents: { 'grok-bot': ready({ allowed: false, installed: false }) },
    }))).toEqual({ ok: false, reason: 'agent_not_remote' });
  });

  it('host_disconnected beats not_selected / not allowed / not installed', () => {
    expect(profileAvailableOnHost(SONNET, connected({
      state: 'disconnected',
      selection: { agents: ['codex'] },
      agents: { 'claude-code': ready({ allowed: false, installed: false }) },
    }))).toEqual({ ok: false, reason: 'host_disconnected' });
  });

  it('not_selected_for_host beats install/login nags when the agent type is deselected', () => {
    expect(profileAvailableOnHost(SONNET, connected({
      selection: { agents: ['codex'] },
      agents: { 'claude-code': ready({ installed: false, loggedIn: false }) },
    }))).toEqual({ ok: false, reason: 'not_selected_for_host' });
  });

  it('not_selected_for_host when profiles[type] omits the profile id', () => {
    expect(profileAvailableOnHost(GPT5, connected({
      selection: { agents: ['codex'], profiles: { codex: ['codex:o3'] } },
    }))).toEqual({ ok: false, reason: 'not_selected_for_host' });
    expect(profileAvailableOnHost(O3, connected({
      selection: { agents: ['codex'], profiles: { codex: ['codex:o3'] } },
    }))).toEqual({ ok: true });
  });

  it('skips the profile-id check when id is omitted (sidecar is agent-level)', () => {
    expect(profileAvailableOnHost(
      { agentType: 'codex', model: 'gpt-5' },
      connected({ selection: { agents: ['codex'], profiles: { codex: ['codex:o3'] } } }),
    )).toEqual({ ok: true });
  });

  it('agent_not_allowed when the node sends allowed: false (selected and installed)', () => {
    expect(profileAvailableOnHost(SONNET, connected({
      selection: { agents: ['claude-code'] },
      agents: { 'claude-code': ready({ allowed: false }) },
    }))).toEqual({ ok: false, reason: 'agent_not_allowed' });
  });

  it('agent_not_installed when allowed but the CLI is missing', () => {
    expect(profileAvailableOnHost(SONNET, connected({
      agents: { 'claude-code': ready({ installed: false }) },
    }))).toEqual({ ok: false, reason: 'agent_not_installed' });
  });

  it('does not turn an old-node missing CLI into agent_not_allowed', () => {
    expect(profileAvailableOnHost(SONNET, connected({
      agents: { 'claude-code': { installed: false, methods: [] } },
    }))).toEqual({ ok: false, reason: 'agent_not_installed' });
  });

  it('loggedIn: false does not block (warning-only; reconcile reports it)', () => {
    expect(profileAvailableOnHost(SONNET, connected({
      agents: { 'claude-code': ready({ loggedIn: false }) },
    }))).toEqual({ ok: true });
  });

  it('loggedIn: undefined is allowed through', () => {
    expect(profileAvailableOnHost(SONNET, connected({
      agents: { 'claude-code': { installed: true, methods: [], allowed: true } },
    }))).toEqual({ ok: true });
  });

  it('model_not_on_host is last, after selection and allowed/installed', () => {
    expect(profileAvailableOnHost(SONNET, connected({
      models: { 'claude-code': ['opus'] },
    }))).toEqual({ ok: false, reason: 'model_not_on_host' });
  });

  it('selection undefined and null leave current behaviour unchanged', () => {
    const base = connected({ agents: { 'claude-code': ready() }, models: { 'claude-code': ['sonnet'] } });
    expect(profileAvailableOnHost(SONNET, { ...base, selection: undefined })).toEqual({ ok: true });
    expect(profileAvailableOnHost(SONNET, { ...base, selection: null })).toEqual({ ok: true });
    expect(profileAvailableOnHost(SONNET, { state: 'connected', hello: base.hello })).toEqual({ ok: true });
  });

  it('empty agents list offers nothing', () => {
    expect(profileAvailableOnHost(SONNET, connected({ selection: { agents: [] } })))
      .toEqual({ ok: false, reason: 'not_selected_for_host' });
  });
});

const LOOKUP = {
  hasAgent: (t: string) => ['claude-code', 'codex', 'cursor', 'hermes', 'grok-bot', 'pi'].includes(t),
  profile: (id: string) => {
    const rows: Record<string, { agentType: string; model: string }> = {
      'claude-code:sonnet': { agentType: 'claude-code', model: 'sonnet' },
      'codex:gpt-5': { agentType: 'codex', model: 'gpt-5' },
      'codex:o3': { agentType: 'codex', model: 'o3' },
      'hermes:pro': { agentType: 'hermes', model: 'pro' },
      'cursor:x': { agentType: 'cursor', model: 'x' },
      'grok-bot:default': { agentType: 'grok-bot', model: 'default' },
      'pi:default': { agentType: 'pi', model: 'default' },
    };
    return rows[id];
  },
};

function codes(issues: SelectionIssue[]): Array<Pick<SelectionIssue, 'code' | 'agentType' | 'profileId' | 'hard'>> {
  return issues;
}

describe('reconcileHostSelection (D5)', () => {
  it('maps an empty hello (never connected) to hard agent_not_allowed_on_host per selected type', () => {
    // Route-level 409 host_not_ready is Task 4; reconcile still flags each named type.
    expect(codes(reconcileHostSelection({ agents: ['codex'] }, { agents: {}, models: {} }, LOOKUP))).toEqual([
      { code: 'agent_not_allowed_on_host', agentType: 'codex', hard: true },
    ]);
  });

  it('hard agent_not_remote when grok-bot is in agents or profiles', () => {
    expect(codes(reconcileHostSelection({ agents: ['grok-bot'] }, NEW_HELLO, LOOKUP))).toEqual([
      { code: 'agent_not_remote', agentType: 'grok-bot', hard: true },
    ]);
    expect(codes(reconcileHostSelection(
      { profiles: { 'grok-bot': ['grok-bot:default'] } },
      NEW_HELLO,
      LOOKUP,
    ))).toEqual([
      { code: 'agent_not_remote', agentType: 'grok-bot', hard: true },
    ]);
  });

  it('hard unknown_agent when the hub registry does not have the type', () => {
    expect(codes(reconcileHostSelection({ agents: ['nope'] }, NEW_HELLO, LOOKUP))).toEqual([
      { code: 'unknown_agent', agentType: 'nope', hard: true },
    ]);
  });

  it('hard agent_not_allowed_on_host when the node disallows the type', () => {
    expect(codes(reconcileHostSelection({ agents: ['hermes'] }, NEW_HELLO, LOOKUP))).toEqual([
      { code: 'agent_not_allowed_on_host', agentType: 'hermes', hard: true },
    ]);
  });

  it('old-node allowed fallback: not installed is a hard not-allowed at save time', () => {
    expect(codes(reconcileHostSelection({ agents: ['hermes'] }, OLD_HELLO, LOOKUP))).toEqual([
      { code: 'agent_not_allowed_on_host', agentType: 'hermes', hard: true },
    ]);
    expect(codes(reconcileHostSelection({ agents: ['claude-code'] }, OLD_HELLO, LOOKUP))).toEqual([]);
  });

  it('hard profiles_for_unselected_agent when a profiles key is outside agents', () => {
    expect(codes(reconcileHostSelection(
      { agents: ['codex'], profiles: { hermes: ['hermes:pro'] } },
      NEW_HELLO,
      LOOKUP,
    ))).toEqual([
      { code: 'profiles_for_unselected_agent', agentType: 'hermes', hard: true },
    ]);
  });

  it('hard unknown_profile when the id is missing or its agentType does not match the key', () => {
    expect(codes(reconcileHostSelection(
      { agents: ['codex'], profiles: { codex: ['codex:missing'] } },
      NEW_HELLO,
      LOOKUP,
    ))).toEqual([
      { code: 'unknown_profile', agentType: 'codex', profileId: 'codex:missing', hard: true },
    ]);
    expect(codes(reconcileHostSelection(
      { agents: ['codex'], profiles: { codex: ['claude-code:sonnet'] } },
      NEW_HELLO,
      LOOKUP,
    ))).toEqual([
      { code: 'unknown_profile', agentType: 'codex', profileId: 'claude-code:sonnet', hard: true },
    ]);
  });

  it('soft agent_not_installed when allowed but the CLI is missing', () => {
    expect(codes(reconcileHostSelection({ agents: ['cursor'] }, NEW_HELLO, LOOKUP))).toEqual([
      { code: 'agent_not_installed', agentType: 'cursor', hard: false },
    ]);
  });

  it('soft agent_not_logged_in when loggedIn is false; undefined is not an issue', () => {
    const hello: Partial<NodeHello> = {
      agents: {
        codex: { installed: true, methods: [], allowed: true, loggedIn: false },
        'claude-code': { installed: true, methods: [], allowed: true },
      },
      models: {},
    };
    expect(codes(reconcileHostSelection({ agents: ['codex', 'claude-code'] }, hello, LOOKUP))).toEqual([
      { code: 'agent_not_logged_in', agentType: 'codex', hard: false },
    ]);
  });

  it('soft model_not_on_host when hello.models[type] is non-empty and lacks the model', () => {
    const hello: Partial<NodeHello> = {
      agents: { codex: ready() },
      models: { codex: ['o3'] },
    };
    expect(codes(reconcileHostSelection(
      { agents: ['codex'], profiles: { codex: ['codex:gpt-5', 'codex:o3'] } },
      hello,
      LOOKUP,
    ))).toEqual([
      { code: 'model_not_on_host', agentType: 'codex', profileId: 'codex:gpt-5', hard: false },
    ]);
  });

  it('does not warn model_not_on_host when models[type] is empty (seed-only)', () => {
    const hello: Partial<NodeHello> = {
      agents: { pi: ready() },
      models: { pi: [] },
    };
    expect(codes(reconcileHostSelection(
      { agents: ['pi'], profiles: { pi: ['pi:default'] } },
      hello,
      LOOKUP,
    ))).toEqual([]);
  });
});
