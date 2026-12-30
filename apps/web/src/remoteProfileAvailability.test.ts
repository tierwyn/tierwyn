import { describe, it, expect } from 'vitest';
import type { AgentProfile, ProfileHostUnavailableReason, RemoteHostView } from '@tierwyn/shared';
import {
  PROFILE_HOST_UNAVAILABLE_LABELS,
  filterChatProfilesForHost,
  hiddenOnHost,
  remoteProfileAvailability,
} from './remoteProfileAvailability.js';

function profile(id: string, agentType: string, model: string): AgentProfile {
  return {
    id,
    agentType,
    model,
    label: id,
    description: '',
    vision: false,
    steer: false,
    enabled: true,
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

const claude = profile('claude-code:sonnet', 'claude-code', 'claude-sonnet-4-6');
const opus = profile('claude-code:opus', 'claude-code', 'claude-opus-4-8');
const copilot = profile('copilot:gpt-5', 'copilot', 'gpt-5');
const grok = profile('grok-bot:default', 'grok-bot', 'default');

const installedClaude: RemoteHostView['hello'] = {
  agents: { 'claude-code': { installed: true, methods: [] } },
  models: { 'claude-code': ['claude-sonnet-4-6'] },
};

describe('remoteProfileAvailability', () => {
  it('returns {} for a local project (host undefined)', () => {
    expect(remoteProfileAvailability([claude, grok], undefined)).toEqual({});
  });

  it('greys every profile on a disconnected host', () => {
    const disconnected = host({ state: 'disconnected', hello: installedClaude });
    expect(remoteProfileAvailability([claude, grok], disconnected)).toEqual({
      [claude.id]: 'host offline',
      [grok.id]: 'local only',
    });
  });

  it('greys an uninstalled agent with not installed on host', () => {
    const h = host({
      hello: {
        agents: { 'claude-code': { installed: false, methods: [] } },
        models: {},
      },
    });
    expect(remoteProfileAvailability([claude], h)).toEqual({
      [claude.id]: 'not installed on host',
    });
  });

  it('keeps a seed-only adapter available when models is []', () => {
    const h = host({
      hello: {
        agents: { copilot: { installed: true, methods: [] } },
        models: { copilot: [] },
      },
    });
    expect(remoteProfileAvailability([copilot], h)).toEqual({});
  });

  it('keeps a seed-only adapter available when models is missing', () => {
    const h = host({
      hello: {
        agents: { copilot: { installed: true, methods: [] } },
      },
    });
    expect(remoteProfileAvailability([copilot], h)).toEqual({});
  });

  it('greys a model missing from a non-empty list', () => {
    const h = host({ hello: installedClaude });
    expect(remoteProfileAvailability([claude, opus], h)).toEqual({
      [opus.id]: 'model not on host',
    });
  });

  it("labels grok-bot as local only", () => {
    const h = host({
      hello: {
        agents: { 'grok-bot': { installed: true, methods: [] } },
        models: {},
      },
    });
    expect(remoteProfileAvailability([grok], h)).toEqual({
      [grok.id]: 'local only',
    });
  });

  it('greys a disallowed agent with not allowed on host', () => {
    const h = host({
      hello: {
        agents: { 'claude-code': { installed: false, allowed: false, methods: [] } },
        models: {},
      },
    });
    expect(remoteProfileAvailability([claude], h)).toEqual({
      [claude.id]: 'not allowed on host',
    });
  });

  it('does not grey a logged-out agent (warning-only) while keeping the label in the total map', () => {
    const h = host({
      hello: {
        agents: { 'claude-code': { installed: true, allowed: true, loggedIn: false, methods: [] } },
        models: { 'claude-code': ['claude-sonnet-4-6'] },
      },
    });
    expect(remoteProfileAvailability([claude], h)).toEqual({});
    const labels: Record<ProfileHostUnavailableReason, string> = PROFILE_HOST_UNAVAILABLE_LABELS;
    expect(labels.agent_not_logged_in).toBe('not logged in on host');
    expect(labels.agent_not_allowed).toBe('not allowed on host');
    expect(labels.not_selected_for_host).toBe('not offered on host');
  });

  it('labels deselected profiles when called directly on an unfiltered list', () => {
    const h = host({
      hello: installedClaude,
      selection: { agents: ['copilot'] },
    });
    expect(remoteProfileAvailability([claude], h)).toEqual({
      [claude.id]: 'not offered on host',
    });
  });
});

describe('hiddenOnHost', () => {
  it('returns false for a local project (host undefined)', () => {
    expect(hiddenOnHost(claude, undefined)).toBe(false);
    expect(hiddenOnHost(grok, undefined)).toBe(false);
  });

  it('returns false when host selection is null or undefined (nothing hidden)', () => {
    const withNull = host({ hello: installedClaude, selection: null });
    const withUndef = host({ hello: installedClaude });
    expect(hiddenOnHost(claude, withNull)).toBe(false);
    expect(hiddenOnHost(opus, withNull)).toBe(false);
    expect(hiddenOnHost(copilot, withNull)).toBe(false);
    expect(hiddenOnHost(claude, withUndef)).toBe(false);
  });

  it('returns true when selection.agents excludes the profile agentType', () => {
    const h = host({
      hello: installedClaude,
      selection: { agents: ['copilot'] },
    });
    expect(hiddenOnHost(claude, h)).toBe(true);
    expect(hiddenOnHost(copilot, h)).toBe(false);
  });

  it('returns true when selection.profiles[type] excludes the profile id', () => {
    const h = host({
      hello: {
        agents: { 'claude-code': { installed: true, allowed: true, methods: [] } },
        models: { 'claude-code': ['claude-sonnet-4-6', 'claude-opus-4-8'] },
      },
      selection: {
        agents: ['claude-code'],
        profiles: { 'claude-code': [claude.id] },
      },
    });
    expect(hiddenOnHost(claude, h)).toBe(false);
    expect(hiddenOnHost(opus, h)).toBe(true);
  });

  it('returns false for drift and other non-deselection reasons (those are greyed, not hidden)', () => {
    // host_disconnected (even with a restrictive selection)
    const disconnected = host({
      state: 'disconnected',
      hello: installedClaude,
      selection: { agents: [] },
    });
    expect(hiddenOnHost(claude, disconnected)).toBe(false);

    // agent_not_remote
    const withSelection = host({
      hello: installedClaude,
      selection: { agents: ['claude-code'] },
    });
    expect(hiddenOnHost(grok, withSelection)).toBe(false);

    // agent_not_allowed
    const disallowed = host({
      hello: {
        agents: { 'claude-code': { installed: false, allowed: false, methods: [] } },
        models: {},
      },
      selection: { agents: ['claude-code'] },
    });
    expect(hiddenOnHost(claude, disallowed)).toBe(false);

    // agent_not_installed
    const uninstalled = host({
      hello: {
        agents: { 'claude-code': { installed: false, allowed: true, methods: [] } },
        models: {},
      },
      selection: { agents: ['claude-code'] },
    });
    expect(hiddenOnHost(claude, uninstalled)).toBe(false);

    // model_not_on_host
    const missingModel = host({
      hello: installedClaude,
      selection: { agents: ['claude-code'] },
    });
    expect(hiddenOnHost(opus, missingModel)).toBe(false);
  });
});

describe('filterChatProfilesForHost', () => {
  it('keeps the active conversation profile when it is deselected, and drops other hidden ones', () => {
    const h = host({
      hello: installedClaude,
      selection: { agents: ['copilot'] },
    });
    const kept = filterChatProfilesForHost([claude, opus, copilot], h, claude.id);
    expect(kept.map((p) => p.id)).toEqual([claude.id, copilot.id]);
    expect(remoteProfileAvailability(kept, h)[claude.id]).toBe('not offered on host');
  });

  it('hides hub-disabled hostOnly rows unless they are explicitly selected or the keep id', () => {
    const off = { ...claude, id: 'claude-code:haiku', enabled: false, hostOnly: true as const };
    const h = host({
      hello: {
        agents: { 'claude-code': { installed: true, allowed: true, methods: [] } },
        models: { 'claude-code': ['claude-sonnet-4-6', 'haiku'] },
      },
      selection: { agents: ['claude-code'] },
    });
    expect(filterChatProfilesForHost([claude, off], h).map((p) => p.id)).toEqual([claude.id]);
    const picked = host({
      ...h,
      selection: { agents: ['claude-code'], profiles: { 'claude-code': [claude.id, off.id] } },
    });
    expect(filterChatProfilesForHost([claude, off], picked).map((p) => p.id)).toEqual([claude.id, off.id]);
    expect(filterChatProfilesForHost([claude, off], h, off.id).map((p) => p.id)).toEqual([claude.id, off.id]);
  });
});
