import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { Database } from 'better-sqlite3';
import type { Project, RemoteHostView } from '@tierwyn/shared';
import { openDb } from './db/index.js';
import { runMigrations } from './db/migrate.js';
import { migrations } from './db/migrations/index.js';
import { seedCatalogue, enableAllAgents } from './db/seed.js';
import { catalogue } from './catalogue.js';
import { createProject } from './repositories/projects.js';
import { formatAllUnavailable, selectStartProfile, startFallbackMarker } from './startFallback.js';
import type { UsageCardInput } from './schedules/usageLimitWatcher.js';

const CLAUDE = 'claude-code:opus-4.8';
const HAIKU = 'claude-code:haiku-4.5';
const OPENCLAW = 'openclaw:glm-5-turbo';
const GROK_BOT = 'grok-bot:default';

function limitedCard(): UsageCardInput {
  return {
    id: 'claude-code',
    label: 'Claude Code',
    groups: [{ id: 'd', label: 'd', fiveHourPct: 99 }],
    installed: true,
  };
}

function hostView(over: {
  state?: RemoteHostView['state'];
  installed?: boolean;
  models?: string[];
} = {}): RemoteHostView {
  return {
    id: 'host-1',
    name: 'box',
    state: over.state ?? 'connected',
    hello: {
      agents: { 'claude-code': { installed: over.installed ?? true, methods: [] } },
      models: { 'claude-code': over.models ?? ['claude-opus-4-8', 'claude-haiku-4-5'] },
    },
    allowMcpSecrets: true,
    allowAgentEnvSecrets: false,
    createdAt: Date.now(),
  };
}

describe('selectStartProfile', () => {
  let db: Database;
  let project: Project;

  beforeEach(() => {
    db = openDb(':memory:');
    runMigrations(db, migrations);
    seedCatalogue(db);
    enableAllAgents(db);
    catalogue.load(db);
    project = createProject(db, { name: 'p', rootPath: '/tmp/p' });
  });

  const installed = () => true;

  function base(over: Partial<Parameters<typeof selectStartProfile>[0]> = {}) {
    return {
      db,
      project,
      profileIds: [CLAUDE] as readonly string[],
      isAgentInstalled: installed,
      ...over,
    };
  }

  it('alwaysProbeUsage probes a one-entry list', async () => {
    const probe = vi.fn(async () => limitedCard());
    const r = await selectStartProfile(base({ probeUsageCard: probe, alwaysProbeUsage: true }));
    expect(probe).toHaveBeenCalledTimes(1);
    expect(r.ok).toBe(false);
  });

  it('one-entry list: winner is the primary, probe not called, no marker', async () => {
    const probe = vi.fn(async () => limitedCard());
    const r = await selectStartProfile(base({ probeUsageCard: probe }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.profile.id).toBe(CLAUDE);
    expect(r.fallbackIndex).toBe(0);
    expect(r.marker).toBeUndefined();
    expect(probe).not.toHaveBeenCalled();
  });

  it('empty fallbacks / single id: probe not called', async () => {
    const probe = vi.fn(async () => limitedCard());
    const r = await selectStartProfile(base({
      profileIds: [CLAUDE, '  ', ''],
      probeUsageCard: probe,
    }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.profile.id).toBe(CLAUDE);
    expect(probe).not.toHaveBeenCalled();
  });

  it('primary disabled, fallback enabled → fallback wins with disabled marker', async () => {
    db.prepare('UPDATE agent_models SET enabled_flag = 0 WHERE id = ?').run(CLAUDE);
    catalogue.load(db);
    const r = await selectStartProfile(base({ profileIds: [CLAUDE, HAIKU] }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.profile.id).toBe(HAIKU);
    expect(r.fallbackIndex).toBe(1);
    expect(r.marker).toContain('Started on');
    expect(r.marker).toContain('disabled');
    const primary = catalogue.getProfile(CLAUDE);
    // still in catalogue, just disabled — label is known
    expect(r.marker).toBe(startFallbackMarker(
      catalogue.getProfile(HAIKU)!.label,
      primary?.label ?? CLAUDE,
      'disabled',
    ));
  });

  it('primary usage limited → fallback wins, marker contains limited', async () => {
    const probe = vi.fn(async (agentType: string) => {
      if (agentType === 'claude-code') return limitedCard();
      return { groups: [{ id: 'd', label: 'd', fiveHourPct: 10 }], installed: true };
    });
    const r = await selectStartProfile(base({
      profileIds: [CLAUDE, OPENCLAW],
      probeUsageCard: probe,
    }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.profile.id).toBe(OPENCLAW);
    expect(r.marker).toContain('limited');
    expect(r.marker).toMatch(/^Started on /);
  });

  it('primary usage unclassified (error card) → primary wins', async () => {
    const probe = vi.fn(async () => ({ error: 'boom', groups: [] as never[] }));
    const r = await selectStartProfile(base({
      profileIds: [CLAUDE, HAIKU],
      probeUsageCard: probe,
    }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.profile.id).toBe(CLAUDE);
    expect(r.marker).toBeUndefined();
  });

  it('primary usage unclassified (ok: false, empty groups) → primary wins', async () => {
    const r = await selectStartProfile(base({
      profileIds: [CLAUDE, HAIKU],
      probeUsageCard: async () => ({ ok: false, groups: [] }),
    }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.profile.id).toBe(CLAUDE);
  });

  it('primary usage throw → primary wins', async () => {
    const r = await selectStartProfile(base({
      profileIds: [CLAUDE, HAIKU],
      probeUsageCard: async () => { throw new Error('secret prompt text'); },
    }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.profile.id).toBe(CLAUDE);
  });

  it('primary usage timeout → primary wins', async () => {
    vi.useFakeTimers();
    const probe = vi.fn(() => new Promise<UsageCardInput>(() => {}));
    const pending = selectStartProfile(base({
      profileIds: [CLAUDE, HAIKU],
      probeUsageCard: probe,
      usageProbeTimeoutMs: 5_000,
    }));
    await vi.advanceTimersByTimeAsync(5_000);
    const r = await pending;
    vi.useRealTimers();
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.profile.id).toBe(CLAUDE);
  });

  it('does not import QUOTA_SHAPE', () => {
    const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'startFallback.ts'), 'utf8');
    expect(src).not.toMatch(/QUOTA_SHAPE|matchesQuotaShape/);
  });

  it('duplicate fallback id equal to primary is tried once', async () => {
    const probe = vi.fn(async () => ({ groups: [{ id: 'd', label: 'd', fiveHourPct: 10 }], installed: true }));
    const r = await selectStartProfile(base({
      profileIds: [CLAUDE, CLAUDE, HAIKU],
      probeUsageCard: probe,
    }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.profile.id).toBe(CLAUDE);
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it('permission mode prompt skips a bypass-only primary and takes a permission-capable fallback', async () => {
    const r = await selectStartProfile(base({
      profileIds: [OPENCLAW, CLAUDE],
      parentInteractionMode: 'prompt',
    }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.profile.id).toBe(CLAUDE);
    expect(r.marker).toContain('incompatible with permission mode');
  });

  it('role mcpServers skips an adapter with registryInjection unsupported', async () => {
    const r = await selectStartProfile(base({
      profileIds: [OPENCLAW, CLAUDE],
      mcpServers: ['x'],
    }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.profile.id).toBe(CLAUDE);
    expect(r.marker).toContain('unable to use the role MCP servers');
  });

  it('needsVision skips vision:false', async () => {
    const r = await selectStartProfile(base({
      profileIds: [HAIKU, CLAUDE],
      needsVision: true,
    }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.profile.id).toBe(CLAUDE);
    expect(r.marker).toContain('unable to read images');
  });

  it('remote host_disconnected fails the whole selection even if a later entry exists', async () => {
    const remote = { ...project, remoteHostId: 'host-1' };
    const r = await selectStartProfile(base({
      project: remote,
      hostView: hostView({ state: 'disconnected' }),
      profileIds: [CLAUDE, HAIKU],
    }));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error).toBe('not available on host');
    expect(r.skipped[0]?.reason).toBe('host_disconnected');
  });

  it('all entries limited → ok: false and the error lists both labels', async () => {
    const r = await selectStartProfile(base({
      profileIds: [CLAUDE, HAIKU],
      probeUsageCard: async () => limitedCard(),
    }));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    const claudeLabel = catalogue.getProfile(CLAUDE)!.label;
    const haikuLabel = catalogue.getProfile(HAIKU)!.label;
    expect(r.error).toBe(formatAllUnavailable([
      { profileId: CLAUDE, label: claudeLabel, reason: 'limited' },
      { profileId: HAIKU, label: haikuLabel, reason: 'limited' },
    ]));
    expect(r.error).toContain(claudeLabel);
    expect(r.error).toContain(haikuLabel);
    expect(r.error).toMatch(/^All profiles unavailable:/);
  });

  it('order is preserved: first usable wins, later entries are not probed', async () => {
    const probed: string[] = [];
    const r = await selectStartProfile(base({
      profileIds: [HAIKU, CLAUDE, OPENCLAW],
      probeUsageCard: async (agentType, model) => {
        probed.push(`${agentType}:${model}`);
        return { groups: [{ id: 'd', label: 'd', fiveHourPct: 10 }], installed: true };
      },
    }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.profile.id).toBe(HAIKU);
    expect(probed).toHaveLength(1);
    expect(probed[0]).toContain('claude-haiku-4-5');
  });

  it('isolated project skips a non-isolatable primary', async () => {
    const isolated = { ...project, kind: 'isolated' as const };
    const r = await selectStartProfile(base({
      project: isolated,
      profileIds: [GROK_BOT, CLAUDE],
    }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.profile.id).toBe(CLAUDE);
    expect(r.marker).toContain('not isolatable');
  });

  it('grok-bot busy skips to a non-bot fallback', async () => {
    const r = await selectStartProfile(base({
      profileIds: [GROK_BOT, CLAUDE],
      grokBotBusy: true,
      grokBotUsable: true,
    }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.profile.id).toBe(CLAUDE);
    expect(r.marker).toContain('unavailable');
  });

  it('stops probing once the total budget is spent and takes the next entry', async () => {
    const probe = vi.fn((_a: string, _m: string) => new Promise<UsageCardInput>(() => {}));
    const r = await selectStartProfile({
      db,
      profileIds: ['claude-code:opus-4.8', 'claude-code:haiku-4.5', 'claude-code:sonnet-4.6'],
      project,
      isAgentInstalled: () => true,
      probeUsageCard: probe,
      usageProbeBudgetMs: 0,
    });
    expect(r.ok).toBe(true);
    expect(probe).not.toHaveBeenCalled();
  });

  it('skips a Grok Bot the project does not allow', async () => {
    const r = await selectStartProfile({
      db,
      profileIds: ['grok-bot:default', 'claude-code:haiku-4.5'],
      project,
      isAgentInstalled: () => true,
      grokBotAllowed: () => false,
    });
    expect(r.ok && r.profile.id).toBe('claude-code:haiku-4.5');
    expect(r.skipped[0]?.reason).toBe('grok_bot');
  });
});
