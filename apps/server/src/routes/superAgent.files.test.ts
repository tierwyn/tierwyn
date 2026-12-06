import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import express from 'express';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { execFileSync } from 'child_process';
import { createServer, type Server } from 'node:http';
import Database from 'better-sqlite3';
import type { RemoteHostView } from '@tierwyn/shared';
import { runMigrations } from '../db/migrate.js';
import { migrations } from '../db/migrations/index.js';
import { seedDefaultSettings } from '../db/seed.js';
import { createProject } from '../repositories/projects.js';
import { createConversation } from '../repositories/conversations.js';
import { createSession } from '../repositories/sessions.js';
import { ensureDefaultSuper, getDefaultSuper, superWorkspaceDir, upsertGrant, updateSuper } from '../repositories/super.js';
import { createPendingHost, updateRemoteHost } from '../repositories/remoteHosts.js';
import { issueSpawnToken, SUPER_CAPABILITIES, SUPER_CAP_PROFILE } from '../spawn/tokens.js';
import { registerSuperAgentRoutes, type SuperAgentRouteDeps } from './superAgent.js';

const NOW = 1_800_000_000_000;
const PROFILE_ID = 'claude-code:test-model';

let db: Database.Database;
let app: express.Express;
let server: Server;
let port: number;
let dataDir: string;
let hubRoot: string;
let otherRoot: string;
let superToken: string;
let projectA: string;
let projectB: string;
let remoteProject: string;
let hostId: string;
let rpcCalls: Array<{ m: string; p: unknown }>;
let rpcImpl: (m: string, p: unknown) => Promise<unknown>;
let helloFeatures: string[];

function viewFor(id: string): RemoteHostView | undefined {
  if (id !== hostId) return undefined;
  return {
    id,
    name: 'box',
    state: 'connected',
    hello: { features: helloFeatures, roots: ['/remote/root'] },
    allowMcpSecrets: false,
    allowAgentEnvSecrets: false,
    createdAt: NOW,
  };
}

function stubDeps(): SuperAgentRouteDeps {
  return {
    getDb: () => db,
    dataDir,
    nodeHub: {
      link: () => ({
        request: async <T,>(m: string, p?: unknown): Promise<T> => {
          rpcCalls.push({ m, p });
          return (await rpcImpl(m, p)) as T;
        },
      }),
    },
    remoteHostView: viewFor,
    sessionManager: {} as SuperAgentRouteDeps['sessionManager'],
    usage: {} as SuperAgentRouteDeps['usage'],
  };
}

beforeEach(async () => {
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db, migrations);
  seedDefaultSettings(db);
  hubRoot = mkdtempSync(join(tmpdir(), 'tierwyn-super-hub-'));
  dataDir = join(hubRoot, 'data');
  mkdirSync(dataDir, { recursive: true });
  otherRoot = mkdtempSync(join(tmpdir(), 'tierwyn-super-other-'));
  rpcCalls = [];
  helloFeatures = ['files_grep'];
  rpcImpl = async () => { throw new Error('unexpected rpc'); };

  db.prepare(`INSERT INTO agents (id, type, label, created_at) VALUES ('claude-code', 'claude-code', 'Claude Code', ?)`).run(NOW);
  db.prepare(
    `INSERT INTO agent_models (id, agent_id, model_name, label, enabled_flag, created_at)
     VALUES (?, 'claude-code', 'test-model', 'Test', 1, ?)`,
  ).run(PROFILE_ID, NOW);

  writeFileSync(join(dataDir, 'x.txt'), 'hidden\n');
  writeFileSync(join(dataDir, 'prod.db'), 'SQLITE-FAKE\n');
  const superAgent = ensureDefaultSuper(db, dataDir);
  updateSuper(db, superAgent.id, { enabled: true, profileId: PROFILE_ID });

  mkdirSync(join(hubRoot, 'src'));
  writeFileSync(join(hubRoot, 'src/a.ts'), 'export const n = 1;\n');
  writeFileSync(join(hubRoot, '.env'), 'SECRET=1\n');
  writeFileSync(join(otherRoot, '.env'), 'OTHER=1\n');
  symlinkSync(join(otherRoot, '.env'), join(hubRoot, 'notes'));

  const pA = createProject(db, { name: 'Alpha', rootPath: hubRoot });
  const pB = createProject(db, { name: 'Beta', rootPath: '/tmp/b-unrelated' });
  projectA = pA.id;
  projectB = pB.id;
  upsertGrant(db, superAgent.id, projectA, 'observe');

  const host = createPendingHost(db, 'box', 'tokhash', NOW + 60_000);
  hostId = host.id;
  updateRemoteHost(db, hostId, { superAccess: true });
  const remote = createProject(db, { name: 'Remote', rootPath: '/remote/root', remoteHostId: hostId });
  remoteProject = remote.id;
  upsertGrant(db, superAgent.id, remoteProject, 'observe');

  const superConv = createConversation(db, { projectId: superAgent.projectId, title: 'Overseer' });
  const superSess = createSession(db, {
    id: 'sess-super',
    conversationId: superConv.id,
    agentId: 'claude-code',
    agentModelId: PROFILE_ID,
  });
  superToken = issueSpawnToken(superConv.id, superSess.id, SUPER_CAPABILITIES, SUPER_CAP_PROFILE);

  app = express();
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
  rmSync(hubRoot, { recursive: true, force: true });
  rmSync(otherRoot, { recursive: true, force: true });
});

async function get(path: string): Promise<{ status: number; body: any }> {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    headers: { authorization: `Bearer ${superToken}` },
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

describe('GET /agent/super/files/list hub', () => {
  it('hides .env and data/', async () => {
    const res = await get(`/agent/super/files/list?projectId=${projectA}`);
    expect(res.status).toBe(200);
    const names = (res.body.entries as { name: string }[]).map((e) => e.name);
    expect(names).toContain('src');
    expect(names).not.toContain('.env');
    expect(names).not.toContain('data');
    expect(res.body.trust).toMatch(/^UNTRUSTED:/);
  });
});

describe('GET /agent/super/files/read hub', () => {
  it('reads src/a.ts text', async () => {
    const res = await get(`/agent/super/files/read?projectId=${projectA}&path=src/a.ts`);
    expect(res.status).toBe(200);
    expect(res.body.text).toContain('export const n = 1;');
  });

  it('read .env is 403', async () => {
    const res = await get(`/agent/super/files/read?projectId=${projectA}&path=.env`);
    expect(res.status).toBe(403);
  });

  it('read symlink notes -> ../other/.env is 403', async () => {
    const res = await get(`/agent/super/files/read?projectId=${projectA}&path=notes`);
    expect(res.status).toBe(403);
  });

  it('absolute, ~ and .. paths are 400 bad_path', async () => {
    for (const path of ['/etc/passwd', '~/x', '../x']) {
      const res = await get(`/agent/super/files/read?projectId=${projectA}&path=${encodeURIComponent(path)}`);
      expect(res.status).toBe(400);
      expect(res.body.decision ?? res.body.code ?? res.body.error).toMatch(/bad_path/);
    }
  });

  it('ungranted project is 403', async () => {
    const res = await get(`/agent/super/files/read?projectId=${projectB}&path=src/a.ts`);
    expect(res.status).toBe(403);
  });
});

describe('GET /agent/super/files/* remote', () => {
  it('bad paths make no RPC', async () => {
    for (const path of ['/etc/passwd', '~/x', '../x']) {
      rpcCalls.length = 0;
      const res = await get(`/agent/super/files/read?projectId=${remoteProject}&path=${encodeURIComponent(path)}`);
      expect(res.status).toBe(400);
      expect(rpcCalls).toEqual([]);
    }
  });

  it('node-reported path outside root is 403 and drops data', async () => {
    rpcImpl = async (m) => {
      if (m === 'files.read') {
        return {
          path: '/tmp/escaped/secret',
          size: 4,
          mtimeMs: 1,
          data: Buffer.from('leak').toString('base64'),
        };
      }
      throw new Error(m);
    };
    const res = await get(`/agent/super/files/read?projectId=${remoteProject}&path=src/a.ts`);
    expect(res.status).toBe(403);
    expect(JSON.stringify(res.body)).not.toContain('leak');
  });

  it('remote grep with an old hello is 501 node_update_required', async () => {
    helloFeatures = [];
    const res = await get(`/agent/super/files/grep?projectId=${remoteProject}&q=needle`);
    expect(res.status).toBe(501);
    expect(res.body.decision ?? res.body.code ?? res.body.error).toMatch(/node_update_required/);
    expect(rpcCalls).toEqual([]);
  });

  it('remote with opt-in off is 403 blocked_by_host', async () => {
    updateRemoteHost(db, hostId, { superAccess: false });
    const res = await get(`/agent/super/files/list?projectId=${remoteProject}`);
    expect(res.status).toBe(403);
    expect(res.body.decision ?? res.body.code ?? res.body.error).toMatch(/blocked_by_host/);
  });
});

describe('hub-sensitive hard-deny with masks removed', () => {
  function clearMasks(): void {
    const superAgent = getDefaultSuper(db)!;
    updateSuper(db, superAgent.id, { settings: { ...superAgent.settings, masks: [] } });
  }

  it('refuses the DB, another Super dir, credentials copy, and a symlink escape', async () => {
    clearMasks();
    const superAgent = getDefaultSuper(db)!;
    const otherId = 'super-other';
    mkdirSync(join(dataDir, 'super', otherId), { recursive: true });
    writeFileSync(join(dataDir, 'super', otherId, 'STATE.md'), 'other-secret\n');
    mkdirSync(join(dataDir, 'super-claude', otherId), { recursive: true });
    writeFileSync(join(dataDir, 'super-claude', otherId, '.credentials.json'), '{"tok":1}\n');
    writeFileSync(join(superWorkspaceDir(dataDir, superAgent.id), 'STATE.md'), 'own-notes\n');
    symlinkSync(join(dataDir, 'prod.db'), join(hubRoot, 'src', 'db-link'));

    const dbRead = await get(`/agent/super/files/read?projectId=${projectA}&path=${encodeURIComponent('data/prod.db')}`);
    expect(dbRead.status).toBe(403);

    const otherState = await get(
      `/agent/super/files/read?projectId=${projectA}&path=${encodeURIComponent(`data/super/${otherId}/STATE.md`)}`,
    );
    expect(otherState.status).toBe(403);
    expect(JSON.stringify(otherState.body)).not.toContain('other-secret');

    const otherCreds = await get(
      `/agent/super/files/read?projectId=${projectA}&path=${encodeURIComponent(`data/super-claude/${otherId}/.credentials.json`)}`,
    );
    expect(otherCreds.status).toBe(403);
    expect(JSON.stringify(otherCreds.body)).not.toContain('tok');

    const escape = await get(`/agent/super/files/read?projectId=${projectA}&path=${encodeURIComponent('src/db-link')}`);
    expect(escape.status).toBe(403);
    expect(JSON.stringify(escape.body)).not.toContain('SQLITE-FAKE');

    const ok = await get(`/agent/super/files/read?projectId=${projectA}&path=src/a.ts`);
    expect(ok.status).toBe(200);
    expect(ok.body.text).toContain('export const n = 1;');

    const own = await get(
      `/agent/super/files/read?projectId=${projectA}&path=${encodeURIComponent(`data/super/${superAgent.id}/STATE.md`)}`,
    );
    expect(own.status).toBe(200);
    expect(own.body.text).toContain('own-notes');

    const listed = await get(`/agent/super/files/list?projectId=${projectA}`);
    expect(listed.status).toBe(200);
    const names = (listed.body.entries as { name: string }[]).map((e) => e.name);
    expect(names).not.toContain('data');

    const listData = await get(`/agent/super/files/list?projectId=${projectA}&path=data`);
    expect(listData.status).toBe(403);

    const grepped = await get(`/agent/super/files/grep?projectId=${projectA}&q=${encodeURIComponent('SQLITE-FAKE')}`);
    expect(grepped.status).toBe(200);
    expect(grepped.body.matches ?? []).toEqual([]);

    const dataProject = createProject(db, { name: 'DataRoot', rootPath: dataDir });
    upsertGrant(db, superAgent.id, dataProject.id, 'observe');
    const gitLog = await get(`/agent/super/files/git-log?projectId=${dataProject.id}`);
    expect(gitLog.status).toBe(403);
  });
});

describe('GET /agent/super/files/git-log hub', () => {
  it('returns 3 commits from a tmp repo', async () => {
    execFileSync('git', ['init'], { cwd: hubRoot });
    execFileSync('git', ['config', 'user.email', 't@t'], { cwd: hubRoot });
    execFileSync('git', ['config', 'user.name', 't'], { cwd: hubRoot });
    for (const n of [1, 2, 3]) {
      writeFileSync(join(hubRoot, 'src/a.ts'), `export const n = ${n};\n`);
      execFileSync('git', ['add', 'src/a.ts'], { cwd: hubRoot });
      execFileSync('git', ['commit', '-m', `c${n}`], { cwd: hubRoot });
    }
    const res = await get(`/agent/super/files/git-log?projectId=${projectA}`);
    expect(res.status).toBe(200);
    expect(res.body.commits).toHaveLength(3);
  });
});
