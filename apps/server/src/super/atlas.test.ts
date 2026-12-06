import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import express from 'express';
import { mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { createServer, type Server } from 'node:http';
import Database from 'better-sqlite3';
import type { RemoteHostView } from '@tierwyn/shared';
import { runMigrations } from '../db/migrate.js';
import { migrations } from '../db/migrations/index.js';
import { seedDefaultSettings } from '../db/seed.js';
import { createProject } from '../repositories/projects.js';
import { createConversation } from '../repositories/conversations.js';
import { createSession } from '../repositories/sessions.js';
import { ensureDefaultSuper, upsertGrant, updateSuper } from '../repositories/super.js';
import { createPendingHost, updateRemoteHost } from '../repositories/remoteHosts.js';
import { issueSpawnToken, SUPER_CAPABILITIES, SUPER_CAP_PROFILE } from '../spawn/tokens.js';
import { registerSuperAgentRoutes, type SuperAgentRouteDeps } from '../routes/superAgent.js';

const NOW = 1_800_000_000_000;
const PROFILE_ID = 'claude-code:test-model';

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
});
