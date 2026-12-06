import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import express from 'express';
import { mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { createServer, type Server } from 'node:http';
import Database from 'better-sqlite3';
import type { AgentProfile, RemoteHostView } from '@tierwyn/shared';
import { runMigrations } from '../db/migrate.js';
import { migrations } from '../db/migrations/index.js';
import { seedDefaultSettings } from '../db/seed.js';
import { createProject } from '../repositories/projects.js';
import { createConversation } from '../repositories/conversations.js';
import { createSession } from '../repositories/sessions.js';
import { ensureDefaultSuper, upsertGrant, updateSuper, deleteGrant } from '../repositories/super.js';
import { createPendingHost, updateRemoteHost } from '../repositories/remoteHosts.js';
import { saveTemplate } from '../repositories/settings.js';
import { issueSpawnToken, SUPER_CAPABILITIES, SUPER_CAP_PROFILE } from '../spawn/tokens.js';
import { registerSuperAgentRoutes, type SuperAgentRouteDeps } from '../routes/superAgent.js';

const NOW = 1_800_000_000_000;
const PROFILE_ID = 'claude-code:test-model';
const HOST_ONLY_ID = 'codex:gpt-5';

const hubProfile: AgentProfile = {
  id: PROFILE_ID,
  agentType: 'claude-code',
  model: 'test-model',
  label: 'Test',
  description: '',
  vision: false,
  steer: true,
  enabled: true,
};
const disabledProfile: AgentProfile = {
  id: 'claude-code:off',
  agentType: 'claude-code',
  model: 'off',
  label: 'Off',
  description: '',
  vision: false,
  steer: true,
  enabled: false,
};
const grokBotProfile: AgentProfile = {
  id: 'grok-bot:default',
  agentType: 'grok-bot',
  model: 'default',
  label: 'Grok Bot',
  description: '',
  vision: false,
  steer: true,
  enabled: true,
};
const hostOnlyProfile: AgentProfile = {
  id: HOST_ONLY_ID,
  agentType: 'codex',
  model: 'gpt-5',
  label: 'Codex · GPT-5',
  description: '',
  vision: false,
  steer: true,
  enabled: false,
};

const CATALOGUE = [hubProfile, disabledProfile, grokBotProfile, hostOnlyProfile];
let catalogueRows: AgentProfile[] = CATALOGUE;

let db: Database.Database;
let server: Server;
let port: number;
let dataDir: string;
let superToken: string;
let projectA: string;
let projectB: string;
let convA: string;
let liveIds: Set<string>;
let hostView: RemoteHostView | undefined;

function stubDeps(): SuperAgentRouteDeps {
  return {
    getDb: () => db,
    nodeHub: { link: () => { throw new Error('no node'); } },
    remoteHostView: () => hostView,
    sessionManager: {
      inFlightSessionForConversation: (id: string) => (liveIds.has(id) ? { id: 'live' } : undefined),
    } as SuperAgentRouteDeps['sessionManager'],
    usage: {
      isInstalled: () => false,
      probeClaude: async () => ({ groups: [] }),
      probeCodex: async () => ({ groups: [] }),
      probeGrok: async () => ({ groups: [] }),
      probeAgyGroups: async () => [],
      probeKiro: async () => ({ groups: [] }),
    } as SuperAgentRouteDeps['usage'],
    catalogue: {
      getProfile: (id) => catalogueRows.find((p) => p.id === id),
      listAllProfiles: () => catalogueRows,
    },
  };
}

beforeEach(async () => {
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db, migrations);
  seedDefaultSettings(db);
  dataDir = mkdtempSync(join(tmpdir(), 'tierwyn-atlas-'));
  liveIds = new Set();
  hostView = undefined;
  catalogueRows = CATALOGUE;

  db.prepare(`INSERT INTO agents (id, type, label, created_at) VALUES ('claude-code', 'claude-code', 'Claude Code', ?)`).run(NOW);
  db.prepare(
    `INSERT INTO agent_models (id, agent_id, model_name, label, enabled_flag, created_at)
     VALUES (?, 'claude-code', 'test-model', 'Test', 1, ?)`,
  ).run(PROFILE_ID, NOW);

  const superAgent = ensureDefaultSuper(db, dataDir);
  updateSuper(db, superAgent.id, { enabled: true, profileId: PROFILE_ID });

  const pA = createProject(db, { name: 'Alpha', rootPath: '/tmp/atlas-a' });
  const pB = createProject(db, { name: 'Beta', rootPath: '/tmp/atlas-b' });
  projectA = pA.id;
  projectB = pB.id;
  upsertGrant(db, superAgent.id, projectA, 'observe');

  convA = createConversation(db, { projectId: pA.id, title: 'Alpha live' }).id;
  createConversation(db, { projectId: pB.id, title: 'Beta hidden' });

  const superConv = createConversation(db, { projectId: superAgent.projectId, title: 'Overseer' });
  const superSess = createSession(db, {
    id: 'sess-super',
    conversationId: superConv.id,
    agentId: 'claude-code',
    agentModelId: PROFILE_ID,
  });
  superToken = issueSpawnToken(superConv.id, superSess.id, SUPER_CAPABILITIES, SUPER_CAP_PROFILE);

  const app = express();
  app.use(express.json());
  registerSuperAgentRoutes(app, stubDeps());
  await new Promise<void>((r) => {
    server = createServer(app);
    server.listen(0, '127.0.0.1', r);
  });
  port = (server.address() as { port: number }).port;
});

afterEach(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  rmSync(dataDir, { recursive: true, force: true });
});

async function get(path: string): Promise<{ status: number; body: any }> {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    headers: { authorization: `Bearer ${superToken}` },
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

describe('GET /agent/super/atlas', () => {
  it('contains only granted projects', async () => {
    const res = await get('/agent/super/atlas');
    expect(res.status).toBe(200);
    const ids = (res.body.projects as { projectId: string }[]).map((p) => p.projectId);
    expect(ids).toEqual([projectA]);
    expect(res.body.trust).toMatch(/^UNTRUSTED:/);
  });

  it("a live conversation shows status:'live'", async () => {
    liveIds.add(convA);
    const res = await get('/agent/super/atlas');
    expect(res.status).toBe(200);
    const conv = res.body.projects[0].conversations.find((c: { id: string }) => c.id === convA);
    expect(conv.status).toBe('live');
  });

  it('a git error does not fail the response', async () => {
    const host = createPendingHost(db, 'box', 'h', NOW + 60_000);
    updateRemoteHost(db, host.id, { superAccess: true });
    const remote = createProject(db, { name: 'Remote', rootPath: '/remote/r', remoteHostId: host.id });
    upsertGrant(db, ensureDefaultSuper(db, dataDir).id, remote.id, 'observe');
    hostView = undefined;
    const res = await get('/agent/super/atlas');
    expect(res.status).toBe(200);
    const row = (res.body.projects as { projectId: string; git: { error?: string } }[])
      .find((p) => p.projectId === remote.id);
    expect(row?.git).toEqual({ error: 'host_disconnected' });
  });

  it('projectId of an ungranted project is 403', async () => {
    const res = await get(`/agent/super/atlas?projectId=${projectB}`);
    expect(res.status).toBe(403);
  });

  it('profiles lists enabled rows and excludes disabled and grok-bot', async () => {
    const res = await get('/agent/super/atlas');
    expect(res.status).toBe(200);
    const ids = (res.body.profiles as { id: string }[]).map((p) => p.id);
    expect(ids).toContain(PROFILE_ID);
    expect(ids).not.toContain(disabledProfile.id);
    expect(ids).not.toContain(grokBotProfile.id);
    expect(res.body.profiles[0]).toEqual(expect.objectContaining({
      id: PROFILE_ID,
      label: 'Test',
      agentType: 'claude-code',
      permissionCapable: true,
    }));
  });

  it('roles maps a template role whose profile is in profiles', async () => {
    saveTemplate(db, {
      name: 'team',
      roles: [{ role: 'Implementer', profileId: PROFILE_ID, when: 'code' }],
    });
    const res = await get('/agent/super/atlas');
    expect(res.body.roles).toEqual([
      { template: 'team', role: 'Implementer', profileId: PROFILE_ID },
    ]);
  });

  it('a remote project whose host selection enables a hub-disabled row gets profileIds', async () => {
    const host = createPendingHost(db, 'box', 'h', NOW + 60_000);
    updateRemoteHost(db, host.id, { superAccess: true });
    const remote = createProject(db, { name: 'Remote', rootPath: '/remote/r', remoteHostId: host.id });
    upsertGrant(db, ensureDefaultSuper(db, dataDir).id, remote.id, 'observe');
    hostView = {
      id: host.id,
      name: 'box',
      state: 'connected',
      hello: {
        agents: { codex: { installed: true, methods: [], allowed: true } },
        models: {},
      },
      allowMcpSecrets: true,
      allowAgentEnvSecrets: false,
      createdAt: NOW,
      selection: { agents: ['codex'], profiles: { codex: [HOST_ONLY_ID] } },
    };
    const res = await get('/agent/super/atlas');
    expect(res.status).toBe(200);
    const ids = (res.body.profiles as { id: string }[]).map((p) => p.id);
    expect(ids).toContain(HOST_ONLY_ID);
    const row = (res.body.projects as { projectId: string; profileIds?: string[] }[])
      .find((p) => p.projectId === remote.id);
    expect(row?.profileIds).toContain(HOST_ONLY_ID);
    const hub = (res.body.projects as { projectId: string; profileIds?: string[] }[])
      .find((p) => p.projectId === projectA);
    expect(hub?.profileIds).toBeUndefined();
  });

  it('an empty grant set still has profiles', async () => {
    const superId = ensureDefaultSuper(db, dataDir).id;
    deleteGrant(db, superId, projectA);
    const res = await get('/agent/super/atlas');
    expect(res.status).toBe(200);
    expect(res.body.projects).toEqual([]);
    expect((res.body.profiles as { id: string }[]).map((p) => p.id)).toContain(PROFILE_ID);
  });

  it('keeps every agentType in profiles and roles past a global 200-label slice', async () => {
    const types = [
      'antigravity', 'claude-code', 'codex', 'copilot', 'kimi',
      'kiro', 'openclaw', 'opencode', 'pi', 'qwen',
    ];
    const fat: AgentProfile[] = [];
    for (const agentType of types) {
      for (let i = 0; i < 25; i++) {
        const model = `m${String(i).padStart(3, '0')}`;
        fat.push({
          id: `${agentType}:${model}`,
          agentType,
          model,
          label: `${agentType} · ${model}`,
          description: '',
          vision: false,
          steer: true,
          enabled: true,
        });
      }
    }
    const lateId = 'pi:zai/glm-5.4';
    fat.push({
      id: lateId,
      agentType: 'pi',
      model: 'zai/glm-5.4',
      label: 'zzz Pi · GLM-5.4',
      description: '',
      vision: false,
      steer: true,
      enabled: true,
    });
    catalogueRows = fat;
    saveTemplate(db, {
      name: 'Mixed',
      roles: [{ role: 'GLM-5.4', profileId: lateId, when: 'when asked' }],
    });

    const res = await get('/agent/super/atlas');
    expect(res.status).toBe(200);
    const profiles = res.body.profiles as { id: string; agentType: string; label: string }[];
    const roles = res.body.roles as { template: string; role: string; profileId: string }[];
    const typesInRoster = new Set(profiles.map((p) => p.agentType));
    for (const t of types) {
      expect(typesInRoster.has(t), `profiles dropped agentType ${t}`).toBe(true);
    }
    expect(roles).toEqual(expect.arrayContaining([
      { template: 'Mixed', role: 'GLM-5.4', profileId: lateId },
    ]));
    const labels = fat.map((p) => p.label).sort((a, b) => a.localeCompare(b));
    expect(labels.indexOf('zzz Pi · GLM-5.4')).toBeGreaterThanOrEqual(200);
  });
});
