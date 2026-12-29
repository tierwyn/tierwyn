import { describe, it, expect, afterAll } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { execFileSync } from 'child_process';
import { tmpdir } from 'os';
import { join } from 'path';
import express from 'express';
import Database from 'better-sqlite3';
import { runMigrations } from '../db/migrate.js';
import { migrations } from '../db/migrations/index.js';
import { createProject, getProject } from '../repositories/projects.js';
import { createIsolatedProject } from '../repositories/isolated.js';
import { createSuper, updateSuper } from '../repositories/super.js';
import { createConversation } from '../repositories/conversations.js';
import { createPendingHost, setRemoteHostStatus } from '../repositories/remoteHosts.js';
import { ensureRemoteAgentsProject, REMOTE_AGENTS_PROJECT_ID } from '../db/seed.js';
import { registerProjectMutationRoutes } from './projects.js';
import { RpcError } from '../node/rpc.js';
import { requireAuth } from '../auth/middleware.js';
import { issueSpawnToken, peekSpawnToken, SUPER_CAPABILITIES } from '../spawn/tokens.js';
import type { fsClone } from '../node/clone.js';

type StatPath = { exists: boolean; isDir: boolean; isGitRepo: boolean; underRoots: boolean };

function stubHub(opts: {
  connected?: Iterable<string>;
  stat?: StatPath | ((path: string) => StatPath);
  throwOnRequest?: boolean;
} = {}) {
  const connected = new Set(opts.connected ?? []);
  const calls: { method: string; payload: unknown }[] = [];
  const hub = {
    isConnected: (id: string) => connected.has(id),
    view: (row: { id: string }) => ({ state: connected.has(row.id) ? 'connected' as const : 'disconnected' as const }),
    link: (_id: string) => ({
      request: async (method: string, payload?: unknown) => {
        calls.push({ method, payload });
        if (opts.throwOnRequest) throw new Error('link down');
        const stat = typeof opts.stat === 'function'
          ? opts.stat((payload as { path: string }).path)
          : (opts.stat ?? { exists: true, isDir: true, isGitRepo: true, underRoots: true });
        return stat;
      },
    }),
  };
  return { hub, calls };
}

function boot(
  hub?: ReturnType<typeof stubHub>['hub'],
  opts?: {
    localClone?: typeof fsClone;
    hubRoots?: () => string[];
    lookup?: (host: string) => Promise<string>;
    sessions?: {
      activeSessions(): Array<{ id: string; conversationId: string; lastStatus?: any; steerQueue: unknown[] }>;
      reapParkedSessions(conversationId: string, opts?: { all?: boolean }): Promise<void>;
    };
  },
) {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db, migrations);
  const app = express();
  app.use(express.json());
  registerProjectMutationRoutes(app, () => db, hub, opts);
  const project = createProject(db, { name: 'Tierwyn', rootPath: '/home/x/Projects/Tierwyn' });
  return { db, app, project };
}

function trustedHost(db: Database, name = 'box') {
  const host = createPendingHost(db, name, `tok-${name}`, Date.now() + 60_000);
  setRemoteHostStatus(db, host.id, 'trusted');
  return host;
}

/** JSON against an ephemeral listener; returns status + parsed body. */
function request(
  app: express.Express,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    const server = app.listen(0, () => {
      const { port } = server.address() as { port: number };
      fetch(`http://127.0.0.1:${port}${path}`, {
        method,
        headers: { 'content-type': 'application/json' },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      })
        .then(async (r) => ({ status: r.status, json: await r.json().catch(() => null) }))
        .then((out) => { server.close(); resolve(out); })
        .catch((err) => { server.close(); reject(err); });
    });
  });
}

function patch(app: express.Express, path: string, body: unknown) {
  return request(app, 'PATCH', path, body);
}

describe('PATCH /projects/:id', () => {
  it('renames the project and returns the updated row', async () => {
    const { db, app, project } = boot();
    const res = await patch(app, `/projects/${project.id}`, { name: 'Tierwyn Prod' });
    expect(res.status).toBe(200);
    expect(res.json.project.name).toBe('Tierwyn Prod');
    expect(res.json.project.id).toBe(project.id);
    expect(getProject(db, project.id)?.name).toBe('Tierwyn Prod');
  });

  it('trims surrounding whitespace before saving', async () => {
    const { db, app, project } = boot();
    const res = await patch(app, `/projects/${project.id}`, { name: '  Spaced Out  ' });
    expect(res.status).toBe(200);
    expect(res.json.project.name).toBe('Spaced Out');
    expect(getProject(db, project.id)?.name).toBe('Spaced Out');
  });

  it('400s an empty or whitespace-only name and leaves the row alone', async () => {
    const { db, app, project } = boot();
    for (const name of ['', '   ']) {
      const res = await patch(app, `/projects/${project.id}`, { name });
      expect(res.status).toBe(400);
      expect(res.json.error).toBe('name required');
    }
    expect(getProject(db, project.id)?.name).toBe('Tierwyn');
  });

  it('400s a non-string name', async () => {
    const { app, project } = boot();
    for (const body of [{ name: 42 }, { name: null }, { name: ['a'] }]) {
      const res = await patch(app, `/projects/${project.id}`, body);
      expect(res.status).toBe(400);
      expect(res.json.error).toBe('name required');
    }
  });

  it('400s a name longer than 200 characters after trimming', async () => {
    const { app, project } = boot();
    const res = await patch(app, `/projects/${project.id}`, { name: 'x'.repeat(201) });
    expect(res.status).toBe(400);
    expect(res.json.error).toBe('name too long (max 200)');

    const ok = await patch(app, `/projects/${project.id}`, { name: 'y'.repeat(200) });
    expect(ok.status).toBe(200);
  });

  it('404s an unknown project id', async () => {
    const { app } = boot();
    const res = await patch(app, '/projects/does-not-exist', { name: 'Ghost' });
    expect(res.status).toBe(404);
    expect(res.json.error).toBe('no such project');
  });

  it('validates and persists sandbox', async () => {
    const { db, app, project } = boot();
    const bad = await patch(app, `/projects/${project.id}`, { sandbox: 'bogus' });
    expect(bad.status).toBe(400);
    const ok = await patch(app, `/projects/${project.id}`, { sandbox: 'off' });
    expect(ok.status).toBe(200);
    expect(getProject(db, project.id)?.sandbox).toBe('off');
  });

  it('validates and persists sandboxPaths', async () => {
    const { db, app, project } = boot();
    const bad = await patch(app, `/projects/${project.id}`, { sandboxPaths: [{ path: '/opt/x' }] });
    expect(bad.status).toBe(400);
    const ok = await patch(app, `/projects/${project.id}`, {
      sandboxPaths: [{ path: '/opt/models', mode: 'ro' }],
    });
    expect(ok.status).toBe(200);
    expect(getProject(db, project.id)?.sandboxPaths).toEqual([{ path: '/opt/models', mode: 'ro' }]);
    const cleared = await patch(app, `/projects/${project.id}`, { sandboxPaths: null });
    expect(cleared.status).toBe(200);
    expect(getProject(db, project.id)?.sandboxPaths).toBeUndefined();
  });

  it('validates and persists agentSearchScope; null omits the key', async () => {
    const { db, app, project } = boot();
    const bad = await patch(app, `/projects/${project.id}`, { agentSearchScope: 'global' });
    expect(bad.status).toBe(400);
    expect(bad.json.error).toBe('agentSearchScope must be "off", "project", "all" or null');

    const ok = await patch(app, `/projects/${project.id}`, { agentSearchScope: 'all' });
    expect(ok.status).toBe(200);
    expect(ok.json.project.agentSearchScope).toBe('all');
    expect(getProject(db, project.id)?.agentSearchScope).toBe('all');

    const cleared = await patch(app, `/projects/${project.id}`, { agentSearchScope: null });
    expect(cleared.status).toBe(200);
    expect(cleared.json.project).not.toHaveProperty('agentSearchScope');
    expect(getProject(db, project.id)?.agentSearchScope).toBeUndefined();
  });

  it('409s agentSearchScope on a system project', async () => {
    const { db, app } = boot();
    ensureRemoteAgentsProject(db);
    const res = await patch(app, `/projects/${REMOTE_AGENTS_PROJECT_ID}`, { agentSearchScope: 'all' });
    expect(res.status).toBe(409);
  });

  it('409s sandbox fields on isolated projects but still accepts rules (I-6)', async () => {
    const { db, app } = boot();
    const dataDir = mkdtempSync(join(tmpdir(), 'tierwyn-iso-proj-'));
    try {
      const asst = createIsolatedProject(db, dataDir, { name: 'Research' });
      for (const body of [
        { sandbox: 'off' },
        { sandboxPaths: [{ path: '/opt/models', mode: 'ro' }] },
        { agentSearchScope: 'all' },
        { trustRepoConfig: true },
      ]) {
        const res = await patch(app, `/projects/${asst.id}`, body);
        expect(res.status, JSON.stringify(body)).toBe(409);
        expect(res.json.code ?? res.json.error).toMatch(/isolated_project/);
      }
      const rules = await patch(app, `/projects/${asst.id}`, { rules: 'Be brief.' });
      expect(rules.status).toBe(200);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('updates rootPath when it is an existing absolute directory', async () => {
    const { db, app, project } = boot();
    const rootPath = mkdtempSync(join(tmpdir(), 'tierwyn-proj-'));
    const res = await patch(app, `/projects/${project.id}`, { rootPath });
    expect(res.status).toBe(200);
    expect(res.json.project.rootPath).toBe(rootPath);
    expect(res.json.project.name).toBe('Tierwyn');
    expect(getProject(db, project.id)?.rootPath).toBe(rootPath);
  });

  it('updates name and rootPath together', async () => {
    const { db, app, project } = boot();
    const rootPath = mkdtempSync(join(tmpdir(), 'tierwyn-proj-'));
    const res = await patch(app, `/projects/${project.id}`, { name: 'Moved', rootPath });
    expect(res.status).toBe(200);
    expect(res.json.project.name).toBe('Moved');
    expect(res.json.project.rootPath).toBe(rootPath);
    expect(getProject(db, project.id)?.name).toBe('Moved');
    expect(getProject(db, project.id)?.rootPath).toBe(rootPath);
  });

  it('400s a relative rootPath and leaves the row alone', async () => {
    const { db, app, project } = boot();
    const res = await patch(app, `/projects/${project.id}`, { rootPath: 'relative/path' });
    expect(res.status).toBe(400);
    expect(res.json.error).toBe('rootPath must be an absolute path (leading /)');
    expect(getProject(db, project.id)?.rootPath).toBe('/home/x/Projects/Tierwyn');
  });

  it('400s a rootPath that does not exist on disk and leaves the row alone', async () => {
    const { db, app, project } = boot();
    const res = await patch(app, `/projects/${project.id}`, { rootPath: '/tmp/tierwyn-does-not-exist-xyz' });
    expect(res.status).toBe(400);
    expect(String(res.json.error)).toMatch(/does not exist on disk/);
    expect(getProject(db, project.id)?.rootPath).toBe('/home/x/Projects/Tierwyn');
  });

  it('400s when neither name nor rootPath is provided', async () => {
    const { app, project } = boot();
    const res = await patch(app, `/projects/${project.id}`, { id: 'other' });
    expect(res.status).toBe(400);
    expect(res.json.error).toBe('name, rootPath, rules, rulePresetIds, trustRepoConfig, sandbox, sandboxPaths, sandboxCustom, or agentSearchScope required');
  });

  it('ignores id in the body', async () => {
    const { db, app, project } = boot();
    const res = await patch(app, `/projects/${project.id}`, { name: 'Renamed', id: 'other' });
    expect(res.status).toBe(200);
    expect(res.json.project.id).toBe(project.id);
    expect(getProject(db, project.id)?.id).toBe(project.id);
  });

  it('409s a system project rootPath change and leaves the row unchanged', async () => {
    const { db, app } = boot();
    ensureRemoteAgentsProject(db);
    const rootPath = mkdtempSync(join(tmpdir(), 'tierwyn-proj-'));
    const before = getProject(db, REMOTE_AGENTS_PROJECT_ID)!;
    const res = await patch(app, `/projects/${REMOTE_AGENTS_PROJECT_ID}`, { rootPath });
    expect(res.status).toBe(409);
    expect(res.json.error).toBe('system project cannot be renamed');
    expect(getProject(db, REMOTE_AGENTS_PROJECT_ID)?.rootPath).toBe(before.rootPath);
  });

  it('is idempotent when renaming to the current name', async () => {
    const { app, project } = boot();
    const res = await patch(app, `/projects/${project.id}`, { name: 'Tierwyn' });
    expect(res.status).toBe(200);
    expect(res.json.project.name).toBe('Tierwyn');
    expect(res.json.project.createdAt).toBe(project.createdAt);
  });

  it('409s a system project and leaves the name unchanged', async () => {
    const { db, app } = boot();
    ensureRemoteAgentsProject(db);
    const res = await patch(app, `/projects/${REMOTE_AGENTS_PROJECT_ID}`, { name: 'nope' });
    expect(res.status).toBe(409);
    expect(res.json.error).toBe('system project cannot be renamed');
    expect(getProject(db, REMOTE_AGENTS_PROJECT_ID)?.name).toBe('Grok Bots');
  });

  it('200s a rename of a normal project next to a system project', async () => {
    const { db, app, project } = boot();
    ensureRemoteAgentsProject(db);
    const res = await patch(app, `/projects/${project.id}`, { name: 'Still Fine' });
    expect(res.status).toBe(200);
    expect(res.json.project.name).toBe('Still Fine');
  });

  it('400s when remoteHostId is present in the body, even null or empty', async () => {
    const { db, app, project } = boot();
    const host = trustedHost(db);
    for (const remoteHostId of [host.id, null, '', '   ']) {
      const res = await patch(app, `/projects/${project.id}`, { remoteHostId });
      expect(res.status).toBe(400);
      expect(res.json.error).toBe('remoteHostId is set at create only');
    }
    expect(getProject(db, project.id)?.remoteHostId).toBeUndefined();
  });

  it('400s remoteHostId even when a rename is also supplied', async () => {
    const { db, app, project } = boot();
    const res = await patch(app, `/projects/${project.id}`, { name: 'Nope', remoteHostId: null });
    expect(res.status).toBe(400);
    expect(res.json.error).toBe('remoteHostId is set at create only');
    expect(getProject(db, project.id)?.name).toBe('Tierwyn');
  });

  it('409s a rootPath patch on a remote-host project before existsSync', async () => {
    const { db, app } = boot();
    const host = trustedHost(db);
    const remote = createProject(db, { name: 'OnHost', rootPath: '/remote/repo', remoteHostId: host.id });
    const res = await patch(app, `/projects/${remote.id}`, { rootPath: '/tmp/tierwyn-does-not-exist-xyz' });
    expect(res.status).toBe(409);
    expect(res.json.error).toBe('rootPath of a remote-host project cannot change in P1');
    expect(getProject(db, remote.id)?.rootPath).toBe('/remote/repo');
  });

  it('still 200s a local rootPath patch', async () => {
    const { db, app, project } = boot();
    const rootPath = mkdtempSync(join(tmpdir(), 'tierwyn-proj-'));
    const res = await patch(app, `/projects/${project.id}`, { rootPath });
    expect(res.status).toBe(200);
    expect(res.json.project.rootPath).toBe(rootPath);
  });

  it('still 200s a name patch on a remote-host project', async () => {
    const { db, app } = boot();
    const host = trustedHost(db);
    const remote = createProject(db, { name: 'OnHost', rootPath: '/remote/repo', remoteHostId: host.id });
    const res = await patch(app, `/projects/${remote.id}`, { name: 'Renamed remote' });
    expect(res.status).toBe(200);
    expect(res.json.project.name).toBe('Renamed remote');
    expect(res.json.project.remoteHostId).toBe(host.id);
  });

  it('rejects non-boolean trustRepoConfig with 400', async () => {
    const { app, project } = boot();
    const res = await patch(app, `/projects/${project.id}`, { trustRepoConfig: 'yes' });
    expect(res.status).toBe(400);
    expect(res.json.error).toBe('trustRepoConfig must be a boolean');
  });

  it('toggles trustRepoConfig on a project', async () => {
    const { db, app, project } = boot();
    expect(project.trustRepoConfig).toBe(false);
    const res = await patch(app, `/projects/${project.id}`, { trustRepoConfig: true });
    expect(res.status).toBe(200);
    expect(res.json.project.trustRepoConfig).toBe(true);
    expect(getProject(db, project.id)?.trustRepoConfig).toBe(true);

    const res2 = await patch(app, `/projects/${project.id}`, { trustRepoConfig: false });
    expect(res2.status).toBe(200);
    expect(res2.json.project.trustRepoConfig).toBe(false);
    expect(getProject(db, project.id)?.trustRepoConfig).toBe(false);
  });

  it('reaps parked sessions across the project when trustRepoConfig changes', async () => {
    const reaped: string[] = [];
    let conv1Id = '';
    let conv2Id = '';
    const sessions = {
      activeSessions: () => [
        { id: 's1', conversationId: conv1Id, steerQueue: [] },
        { id: 's2', conversationId: conv2Id, steerQueue: [] },
      ],
      reapParkedSessions: async (cid: string) => { reaped.push(cid); },
    };
    const { db, app, project } = boot(undefined, { sessions });
    const otherProj = createProject(db, { name: 'Other', rootPath: '/tmp/other' });
    const c1 = createConversation(db, { projectId: project.id, title: 'In Project' });
    const c2 = createConversation(db, { projectId: otherProj.id, title: 'Other Project' });
    conv1Id = c1.id;
    conv2Id = c2.id;

    // Flip trustRepoConfig from false to true -> reaps c1
    const res = await patch(app, `/projects/${project.id}`, { trustRepoConfig: true });
    expect(res.status).toBe(200);
    expect(reaped).toEqual([conv1Id]);

    // Send trustRepoConfig: true again (no change) -> no reap
    reaped.length = 0;
    const resSame = await patch(app, `/projects/${project.id}`, { trustRepoConfig: true });
    expect(resSame.status).toBe(200);
    expect(reaped).toEqual([]);
  });
});

describe('POST /projects', () => {
  const remotePath = '/remote/does-not-exist-on-hub';

  it('creates a remote project via fs.statPath and does not hub-existsSync the path', async () => {
    const live = stubHub({
      connected: [],
      stat: { exists: true, isDir: true, isGitRepo: false, underRoots: true },
    });
    const { db, app } = boot(live.hub);
    const host = trustedHost(db);
    live.hub.isConnected = (id: string) => id === host.id;
    live.hub.view = (row: { id: string }) => ({ state: row.id === host.id ? 'connected' as const : 'disconnected' as const });

    const res = await request(app, 'POST', '/projects', {
      name: 'Remote',
      rootPath: remotePath,
      remoteHostId: host.id,
    });
    expect(res.status).toBe(200);
    expect(res.json.project.remoteHostId).toBe(host.id);
    expect(res.json.project.rootPath).toBe(remotePath);
    expect(live.calls).toEqual([{ method: 'fs.statPath', payload: { path: remotePath } }]);
    expect(getProject(db, res.json.project.id)?.remoteHostId).toBe(host.id);
  });

  it('400s when the host is disconnected, untrusted, or missing', async () => {
    const remotePath = '/remote/repo';

    const missing = stubHub({ connected: ['nope'] });
    const { app: missingApp } = boot(missing.hub);
    const missingRes = await request(missingApp, 'POST', '/projects', {
      name: 'X', rootPath: remotePath, remoteHostId: '00000000-0000-4000-8000-000000000099',
    });
    expect(missingRes.status).toBe(400);
    expect(missingRes.json.error).toBe('host not connected');

    const pendingDbBoot = stubHub({ connected: [] });
    const { db: pdb, app: papp } = boot(pendingDbBoot.hub);
    const pending = createPendingHost(pdb, 'pending', 'tok-p', Date.now() + 60_000);
    pendingDbBoot.hub.isConnected = (id: string) => id === pending.id;
    pendingDbBoot.hub.view = (row: { id: string }) => ({ state: row.id === pending.id ? 'connected' as const : 'disconnected' as const });
    const pendingRes = await request(papp, 'POST', '/projects', {
      name: 'X', rootPath: remotePath, remoteHostId: pending.id,
    });
    expect(pendingRes.status).toBe(400);
    expect(pendingRes.json.error).toBe('host not connected');

    const down = stubHub({ connected: [] });
    const { db: ddb, app: dapp } = boot(down.hub);
    const trusted = trustedHost(ddb, 'down');
    const downRes = await request(dapp, 'POST', '/projects', {
      name: 'X', rootPath: remotePath, remoteHostId: trusted.id,
    });
    expect(downRes.status).toBe(400);
    expect(downRes.json.error).toBe('host not connected');
  });

  it('400s when fs.statPath reports the path is outside the host roots', async () => {
    const live = stubHub({
      connected: [],
      stat: { exists: true, isDir: true, isGitRepo: false, underRoots: false },
    });
    const { db, app } = boot(live.hub);
    const host = trustedHost(db);
    live.hub.isConnected = (id: string) => id === host.id;
    live.hub.view = (row: { id: string }) => ({ state: row.id === host.id ? 'connected' as const : 'disconnected' as const });
    const res = await request(app, 'POST', '/projects', {
      name: 'X', rootPath: '/outside', remoteHostId: host.id,
    });
    expect(res.status).toBe(400);
    expect(res.json.error).toBe("rootPath is outside the host's allowed roots");
  });

  it('400s when fs.statPath reports !exists or !isDir', async () => {
    for (const stat of [
      { exists: false, isDir: false, isGitRepo: false, underRoots: true },
      { exists: true, isDir: false, isGitRepo: false, underRoots: true },
    ]) {
      const live = stubHub({ connected: [], stat });
      const { db, app } = boot(live.hub);
      const host = trustedHost(db);
      live.hub.isConnected = (id: string) => id === host.id;
      live.hub.view = (row: { id: string }) => ({ state: row.id === host.id ? 'connected' as const : 'disconnected' as const });
      const res = await request(app, 'POST', '/projects', {
        name: 'X', rootPath: '/remote/file', remoteHostId: host.id,
      });
      expect(res.status).toBe(400);
      expect(res.json.error).toBe('rootPath does not exist on host');
    }
  });

  it('400s host not connected when fs.statPath throws', async () => {
    const live = stubHub({ connected: [], throwOnRequest: true });
    const { db, app } = boot(live.hub);
    const host = trustedHost(db);
    live.hub.isConnected = (id: string) => id === host.id;
    live.hub.view = (row: { id: string }) => ({ state: row.id === host.id ? 'connected' as const : 'disconnected' as const });
    const res = await request(app, 'POST', '/projects', {
      name: 'X', rootPath: '/remote/repo', remoteHostId: host.id,
    });
    expect(res.status).toBe(400);
    expect(res.json.error).toBe('host not connected');
  });

  it('local create still requires existsSync and never calls fs.statPath', async () => {
    const live = stubHub({ connected: [] });
    const { app } = boot(live.hub);
    const res = await request(app, 'POST', '/projects', {
      name: 'Local',
      rootPath: '/tmp/tierwyn-does-not-exist-xyz',
    });
    expect(res.status).toBe(400);
    expect(String(res.json.error)).toMatch(/does not exist on disk/);
    expect(live.calls).toEqual([]);
  });
});

describe('GET /projects', () => {
  it('includes remoteHostId on a created remote row', async () => {
    const live = stubHub({
      connected: [],
      stat: { exists: true, isDir: true, isGitRepo: false, underRoots: true },
    });
    const { db, app } = boot(live.hub);
    const host = trustedHost(db);
    live.hub.isConnected = (id: string) => id === host.id;
    live.hub.view = (row: { id: string }) => ({ state: row.id === host.id ? 'connected' as const : 'disconnected' as const });
    const created = await request(app, 'POST', '/projects', {
      name: 'Remote',
      rootPath: '/remote/repo',
      remoteHostId: host.id,
    });
    expect(created.status).toBe(200);
    const res = await request(app, 'GET', '/projects');
    expect(res.status).toBe(200);
    const row = (res.json.projects as Array<{ id: string; remoteHostId?: string }>)
      .find((p) => p.id === created.json.project.id);
    expect(row?.remoteHostId).toBe(host.id);
  });
});

describe('POST /projects local clone & createIfMissing', () => {
  const tmpDirs: string[] = [];
  function tmp(prefix = 'tierwyn-proj-test-'): string {
    const d = mkdtempSync(join(tmpdir(), prefix));
    tmpDirs.push(d);
    return d;
  }
  afterAll(() => {
    for (const d of tmpDirs) {
      try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  });

  it('cloneUrl without host → stub localClone called with (roots, {url, root}) → project created', async () => {
    const root = tmp();
    const calls: unknown[] = [];
    const stubClone = async (roots: string[], p: { url: string; root: string }) => {
      calls.push({ roots, p });
      return { path: p.root };
    };
    const { app, db } = boot(undefined, {
      localClone: stubClone as never,
      hubRoots: () => [root],
    });
    const target = join(root, 'cloned-app');
    const res = await request(app, 'POST', '/projects', {
      name: 'Local Cloned',
      rootPath: target,
      cloneUrl: 'https://example.com/repo.git',
    });
    expect(res.status).toBe(200);
    expect(res.json.project.name).toBe('Local Cloned');
    expect(calls).toEqual([{ roots: [root], p: { url: 'https://example.com/repo.git', root: target } }]);
    expect(getProject(db, res.json.project.id)?.rootPath).toBe(target);
  });

  it('Disallowed URL → 400, stub not called', async () => {
    const root = tmp();
    const calls: unknown[] = [];
    const stubClone = async (roots: string[], p: { url: string; root: string }) => {
      calls.push({ roots, p });
      return { path: p.root };
    };
    const { app } = boot(undefined, {
      localClone: stubClone as never,
      hubRoots: () => [root],
    });
    const res = await request(app, 'POST', '/projects', {
      name: 'Bad URL',
      rootPath: join(root, 'app'),
      cloneUrl: 'file:///etc/passwd',
    });
    expect(res.status).toBe(400);
    expect(res.json.error).toContain('clone URL not allowed');
    expect(calls).toEqual([]);
  });

  it('Empty roots → 400', async () => {
    const calls: unknown[] = [];
    const stubClone = async (roots: string[], p: { url: string; root: string }) => {
      calls.push({ roots, p });
      return { path: p.root };
    };
    const { app } = boot(undefined, {
      localClone: stubClone as never,
      hubRoots: () => [],
    });
    const res = await request(app, 'POST', '/projects', {
      name: 'No Roots',
      rootPath: '/srv/app',
      cloneUrl: 'https://example.com/repo.git',
    });
    expect(res.status).toBe(400);
    expect(res.json.error).toBe('local clone is disabled (TIERWYN_PROJECT_ROOTS is empty)');
    expect(calls).toEqual([]);
  });

  it('Stub throws RpcError(path_outside_roots) → 400 with server wording', async () => {
    const root = tmp();
    const stubClone = async () => {
      throw new RpcError('path_outside_roots', 'parent outside roots');
    };
    const { app } = boot(undefined, {
      localClone: stubClone as never,
      hubRoots: () => [root],
    });
    const res = await request(app, 'POST', '/projects', {
      name: 'Outside',
      rootPath: join(root, 'outside'),
      cloneUrl: 'https://example.com/repo.git',
    });
    expect(res.status).toBe(400);
    expect(res.json.error).toBe("rootPath's parent is outside the allowed project roots (TIERWYN_PROJECT_ROOTS)");
  });

  it('Stub throws RpcError(busy) → 409', async () => {
    const root = tmp();
    const stubClone = async () => {
      throw new RpcError('busy', 'busy');
    };
    const { app } = boot(undefined, {
      localClone: stubClone as never,
      hubRoots: () => [root],
    });
    const res = await request(app, 'POST', '/projects', {
      name: 'Busy',
      rootPath: join(root, 'busy'),
      cloneUrl: 'https://example.com/repo.git',
    });
    expect(res.status).toBe(409);
    expect(res.json.error).toBe('a clone into that path is already running');
  });

  it('Stub throws plain Error → 400 could not create folder', async () => {
    const root = tmp();
    const stubClone = async () => {
      const err = new Error('permission denied') as NodeJS.ErrnoException;
      err.code = 'EACCES';
      throw err;
    };
    const { app } = boot(undefined, {
      localClone: stubClone as never,
      hubRoots: () => [root],
    });
    const res = await request(app, 'POST', '/projects', {
      name: 'Fail',
      rootPath: join(root, 'fail'),
      cloneUrl: 'https://example.com/repo.git',
    });
    expect(res.status).toBe(400);
    expect(res.json.error).toBe('could not create folder: EACCES');
  });

  it('createIfMissing + missing path with parent under injected roots → created on disk + project', async () => {
    const root = tmp();
    const target = join(root, 'auto-created-dir');
    const { app, db } = boot(undefined, { hubRoots: () => [root] });
    expect(existsSync(target)).toBe(false);

    const res = await request(app, 'POST', '/projects', {
      name: 'Auto Mkdir',
      rootPath: target,
      createIfMissing: true,
    });
    expect(res.status).toBe(200);
    expect(existsSync(target)).toBe(true);
    expect(getProject(db, res.json.project.id)?.rootPath).toBe(target);
  });

  it('createIfMissing + parent outside roots → 400 and nothing created', async () => {
    const root = tmp();
    const outside = tmp();
    const target = join(outside, 'auto-created-dir');
    const { app } = boot(undefined, { hubRoots: () => [root] });

    const res = await request(app, 'POST', '/projects', {
      name: 'Outside Mkdir',
      rootPath: target,
      createIfMissing: true,
    });
    expect(res.status).toBe(400);
    expect(res.json.error).toBe('parent folder must exist inside the allowed project roots');
    expect(existsSync(target)).toBe(false);
  });

  it('missing path without createIfMissing flag → 400 does not exist (unchanged)', async () => {
    const root = tmp();
    const target = join(root, 'never-created');
    const { app } = boot(undefined, { hubRoots: () => [root] });

    const res = await request(app, 'POST', '/projects', {
      name: 'No Flag',
      rootPath: target,
    });
    expect(res.status).toBe(400);
    expect(res.json.error).toBe(`rootPath does not exist on disk: ${target}`);
    expect(existsSync(target)).toBe(false);
  });
});

describe('GET /projects (Super hiding)', () => {
  const dirs: string[] = [];
  afterAll(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });
  const mkTmp = () => {
    const d = mkdtempSync(join(tmpdir(), 'tierwyn-proj-super-'));
    dirs.push(d);
    return d;
  };

  it('hides both disabled and enabled Coordinator projects unconditionally', async () => {
    const dataDir = mkTmp();
    const root = mkTmp();
    const { app, db } = boot();
    const normal = createProject(db, { name: 'Normal', rootPath: root });
    const disabledSuper = createSuper(db, dataDir, { name: 'Disabled Super', profileId: 'claude-code:sonnet' });
    const enabledSuper = createSuper(db, dataDir, { name: 'Enabled Super', profileId: 'claude-code:sonnet' });
    updateSuper(db, enabledSuper.id, { enabled: true });

    const res = await request(app, 'GET', '/projects');
    expect(res.status).toBe(200);
    const ids = (res.json.projects as Array<{ id: string }>).map((p) => p.id);
    expect(ids).toContain(normal.id);
    expect(ids).not.toContain(disabledSuper.projectId);
    expect(ids).not.toContain(enabledSuper.projectId);
  });
});

describe('PATCH /projects/:id custom sandbox (release 1a)', () => {
  it('writes baseline config when setting sandbox="custom" with no sandboxCustom', async () => {
    const { app, project } = boot();
    const res = await patch(app, `/projects/${project.id}`, { sandbox: 'custom' });
    expect(res.status).toBe(200);
    expect(res.json.project.sandbox).toBe('custom');
    expect(res.json.project.sandboxCustom).toEqual({
      networkMode: 'host',
      network: { public: false, private: false, localRules: [] },
      masks: [],
    });
  });

  it('accepts masks, preserves config across Custom -> On -> Custom, and reaps parked sessions', async () => {
    const reaped: string[] = [];
    let convId = '';
    const { app, db, project } = boot(undefined, {
      sessions: {
        activeSessions: () => (convId ? [{ id: 's1', conversationId: convId, steerQueue: [] }] : []),
        reapParkedSessions: async (cid) => { reaped.push(cid); },
      },
    });
    const conv = createConversation(db, { projectId: project.id, title: 'c' });
    convId = conv.id;

    const r1 = await patch(app, `/projects/${project.id}`, {
      sandbox: 'custom',
      sandboxCustom: {
        networkMode: 'host',
        network: { public: false, private: false, localRules: [] },
        masks: ['.env', 'secrets/'],
      },
    });
    expect(r1.status).toBe(200);
    expect(r1.json.project.sandboxCustom.masks).toEqual(['.env', 'secrets/']);
    expect(reaped).toEqual([conv.id]);

    const r2 = await patch(app, `/projects/${project.id}`, { sandbox: 'on' });
    expect(r2.status).toBe(200);
    expect(r2.json.project.sandbox).toBe('on');
    expect(r2.json.project.sandboxCustom.masks).toEqual(['.env', 'secrets/']);

    const r3 = await patch(app, `/projects/${project.id}`, { sandbox: 'custom' });
    expect(r3.status).toBe(200);
    expect(r3.json.project.sandbox).toBe('custom');
    expect(r3.json.project.sandboxCustom.masks).toEqual(['.env', 'secrets/']);
  });

  it('does not overwrite a corrupt sandbox_custom on an unrelated PATCH when already custom (M1)', async () => {
    const { app, db, project } = boot();
    db.prepare(`UPDATE projects SET sandbox = 'custom', sandbox_custom = '{bad-json' WHERE id = ?`).run(project.id);

    const res = await patch(app, `/projects/${project.id}`, { name: 'Renamed' });
    expect(res.status).toBe(200);
    expect(res.json.project.name).toBe('Renamed');
    expect(res.json.project.sandbox).toBe('custom');
    expect(res.json.project.sandboxCustom).toBeUndefined();

    const row = db.prepare(`SELECT sandbox_custom FROM projects WHERE id = ?`).get(project.id) as { sandbox_custom: string };
    expect(row.sandbox_custom).toBe('{bad-json');
  });

  it('rejects bad controlled network, null sandboxCustom on custom, and remote-host custom with 400', async () => {
    const { app, db, project } = boot();
    const rCtrl = await patch(app, `/projects/${project.id}`, {
      sandbox: 'custom',
      sandboxCustom: {
        networkMode: 'controlled',
        network: { public: false, private: true, localRules: [] },
        masks: [],
      },
    });
    expect(rCtrl.status).toBe(400);

    const rNull = await patch(app, `/projects/${project.id}`, {
      sandbox: 'custom',
      sandboxCustom: null,
    });
    expect(rNull.status).toBe(400);

    const host = trustedHost(db, 'rem');
    const remProj = createProject(db, { name: 'Rem', rootPath: '/work/rem', remoteHostId: host.id });
    const rRem = await patch(app, `/projects/${remProj.id}`, { sandbox: 'custom' });
    expect(rRem.status).toBe(501);
    expect(rRem.json.code).toBe('node_update_required');
  });

  it('POST /projects/:id/sandbox/masks/preview returns maskedCount and trackedMatches, excluding .env.example', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tierwyn-mask-prev-'));
    try {
      execFileSync('git', ['init', '-q'], { cwd: dir });
      writeFileSync(join(dir, '.env'), 'SECRET=1');
      writeFileSync(join(dir, '.env.example'), 'EXAMPLE=1');
      writeFileSync(join(dir, 'tracked.key'), 'KEY=1');
      mkdirSync(join(dir, 'secrets'));
      writeFileSync(join(dir, 'secrets/a.txt'), 'A');
      execFileSync('git', ['add', '.env.example', 'tracked.key', 'secrets/a.txt'], { cwd: dir });

      const { app, db } = boot();
      const proj = createProject(db, { name: 'GitProj', rootPath: dir });
      const res = await request(app, 'POST', `/projects/${proj.id}/sandbox/masks/preview`, {
        masks: ['.env*', '*.key', 'secrets/'],
      });
      expect(res.status).toBe(200);
      expect(res.json.maskedCount).toBe(3); // .env, tracked.key, secrets/
      expect(res.json.trackedMatches).toContain('tracked.key');
      expect(res.json.trackedMatches).toContain('secrets/a.txt');
      expect(res.json.trackedMatches).not.toContain('.env.example');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('accepts controlled network and asks for the phrase only when newly allowing the whole LAN', async () => {
    const { app, db, project } = boot();
    const sandboxCustom = {
      networkMode: 'controlled',
      network: { public: false, private: true, localRules: [{ dest: 'private', ports: '443' }] },
      masks: [],
    };
    const first = await patch(app, `/projects/${project.id}`, { sandbox: 'custom', sandboxCustom });
    expect(first.status).toBe(400);
    expect(first.json.code).toBe('confirm_required');
    const ok = await patch(app, `/projects/${project.id}`, {
      sandbox: 'custom', sandboxCustom, confirm: 'allow whole local network',
    });
    expect(ok.status).toBe(200);
    expect(getProject(db, project.id)?.sandboxCustom?.networkMode).toBe('controlled');
    expect((await patch(app, `/projects/${project.id}`, { sandboxCustom })).status).toBe(200);
    const broad = { ...sandboxCustom, network: { ...sandboxCustom.network, localRules: [{ dest: '10.0.0.0/8', ports: '443' }] } };
    expect((await patch(app, `/projects/${project.id}`, { sandboxCustom: broad })).json.code).toBe('confirm_required');
  });

  it('rejects over-limit masks on PATCH and preview', async () => {
    const { app, project } = boot();
    const masks = Array.from({ length: 65 }, (_, i) => `m${i}`);
    const res = await patch(app, `/projects/${project.id}`, {
      sandbox: 'custom',
      sandboxCustom: { networkMode: 'host', network: { public: false, private: false, localRules: [] }, masks },
    });
    expect(res.status).toBe(400);
    const prev = await request(app, 'POST', `/projects/${project.id}/sandbox/masks/preview`, { masks });
    expect(prev.status).toBe(400);
  });

  it('POST sandbox/network/test returns 409 when remote host is disconnected', async () => {
    const { app, db } = boot();
    const host = trustedHost(db, 'net');
    const remote = createProject(db, { name: 'Rem', rootPath: '/work/rem', remoteHostId: host.id });
    const res = await request(app, 'POST', `/projects/${remote.id}/sandbox/network/test`, {
      network: { public: true, private: false, localRules: [] }, host: '8.8.8.8', port: 443,
    });
    expect(res.status).toBe(409);
  });

  it('POST sandbox/network/test is cookie-only: a Bearer token is refused', async () => {
    const app = express();
    app.use(express.json());
    app.use(requireAuth({
      disabled: false,
      configured: true,
      sessionSecret: 'unit-test-session-secret-value-32bytes',
      passwordHash: 'not-used',
      cookieSecure: false,
    }));
    registerProjectMutationRoutes(app, () => { throw new Error('unreachable'); });
    const server = app.listen(0);
    try {
      const { port } = server.address() as { port: number };
      const res = await fetch(`http://127.0.0.1:${port}/projects/p/sandbox/network/test`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${issueSpawnToken('c', 's', SUPER_CAPABILITIES)}` },
      });
      expect(res.status).toBe(401);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('POST sandbox/network/test evaluates the unsaved draft', async () => {
    const { app, project } = boot();
    const url = `/projects/${project.id}/sandbox/network/test`;
    const network = { public: false, private: false, localRules: [] };
    const denied = await request(app, 'POST', url, { network, host: '8.8.8.8', port: 443 });
    expect(denied.status).toBe(200);
    expect(denied.json.allow).toBe(false);
    const open = await request(app, 'POST', url, { network: { ...network, public: true }, host: '8.8.8.8', port: 443 });
    expect(open.json.allow).toBe(true);
    expect((await request(app, 'POST', url, { network })).status).toBe(400);
    expect((await request(app, 'POST', '/projects/nope/sandbox/network/test', { network })).status).toBe(404);
  });

  it('POST sandbox/network/test honours PROJECT_MODEL_HOSTS when agentType is provided', async () => {
    const { app, project } = boot(undefined, { lookup: async () => '140.82.112.5' });
    const url = `/projects/${project.id}/sandbox/network/test`;
    const network = { public: false, private: false, localRules: [] };
    const copilotApi = await request(app, 'POST', url, {
      network,
      host: 'api.github.com',
      port: 443,
      agentType: 'copilot',
    });
    expect(copilotApi.status).toBe(200);
    expect(copilotApi.json.allow).toBe(true);
    const githubWeb = await request(app, 'POST', url, {
      network,
      host: 'github.com',
      port: 443,
      agentType: 'copilot',
    });
    expect(githubWeb.status).toBe(200);
    expect(githubWeb.json.allow).toBe(false);
    const kimiZai = await request(app, 'POST', url, {
      network,
      host: 'api.z.ai',
      port: 443,
      agentType: 'kimi',
      model: 'zai-coding-plan/glm-5.3',
    });
    expect(kimiZai.status).toBe(200);
    expect(kimiZai.json.allow).toBe(true);
  });
});

describe('Phase 2a: plugin opt-in confirmation and Custom in POST /projects', () => {
  const dirs: string[] = [];
  afterAll(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });
  const mkTmp = () => {
    const d = mkdtempSync(join(tmpdir(), 'tierwyn-proj-2a-'));
    dirs.push(d);
    return d;
  };

  it('PATCH requires confirmPlugins for hubPlugins under Internet off, writes nothing on 400, and does not re-ask on re-save', async () => {
    const { app, db, project } = boot();
    const sandboxCustom = {
      networkMode: 'controlled',
      network: { public: false, private: false, localRules: [] },
      masks: [],
      hubPlugins: true,
    };

    const missing = await patch(app, `/projects/${project.id}`, { sandbox: 'custom', sandboxCustom });
    expect(missing.status).toBe(400);
    expect(missing.json.code).toBe('confirm_plugins_required');
    expect(getProject(db, project.id)?.sandbox).toBeUndefined();
    expect(getProject(db, project.id)?.sandboxCustom).toBeUndefined();

    const wrong = await patch(app, `/projects/${project.id}`, {
      sandbox: 'custom', sandboxCustom, confirmPlugins: 'wrong phrase',
    });
    expect(wrong.status).toBe(400);
    expect(wrong.json.code).toBe('confirm_plugins_required');

    const ok = await patch(app, `/projects/${project.id}`, {
      sandbox: 'custom', sandboxCustom, confirmPlugins: 'allow plugins with internet off',
    });
    expect(ok.status).toBe(200);
    expect(getProject(db, project.id)?.sandboxCustom?.hubPlugins).toBe(true);

    // Re-saving an already-accepted config does not ask again.
    const resave = await patch(app, `/projects/${project.id}`, { sandboxCustom });
    expect(resave.status).toBe(200);
  });

  it('PATCH needing both whole-LAN and plugin confirmations requires both phrases', async () => {
    const { app, db, project } = boot();
    const sandboxCustom = {
      networkMode: 'controlled',
      network: { public: false, private: true, localRules: [{ dest: 'private', ports: '443' }] },
      masks: [],
      hubPlugins: true,
    };

    const r1 = await patch(app, `/projects/${project.id}`, { sandbox: 'custom', sandboxCustom });
    expect(r1.status).toBe(400);
    expect(r1.json.code).toBe('confirm_required');

    const r2 = await patch(app, `/projects/${project.id}`, {
      sandbox: 'custom', sandboxCustom, confirm: 'allow whole local network',
    });
    expect(r2.status).toBe(400);
    expect(r2.json.code).toBe('confirm_plugins_required');
    expect(getProject(db, project.id)?.sandboxCustom).toBeUndefined();

    const r3 = await patch(app, `/projects/${project.id}`, {
      sandbox: 'custom',
      sandboxCustom,
      confirm: 'allow whole local network',
      confirmPlugins: 'allow plugins with internet off',
    });
    expect(r3.status).toBe(200);
    expect(getProject(db, project.id)?.sandboxCustom?.hubPlugins).toBe(true);
  });

  it('POST /projects without sandbox gives the same row as before; sandbox="custom" stores defaultProjectSandboxConfig in INSERT', async () => {
    const root = mkTmp();
    const { app, db } = boot();

    const rDefault = await request(app, 'POST', '/projects', { name: 'Plain', rootPath: root });
    expect(rDefault.status).toBe(200);
    expect(rDefault.json.project.sandbox).toBeUndefined();
    expect(rDefault.json.project.sandboxCustom).toBeUndefined();
    const plainRow = db.prepare('SELECT sandbox, sandbox_custom FROM projects WHERE id = ?')
      .get(rDefault.json.project.id) as { sandbox: string | null; sandbox_custom: string | null };
    expect(plainRow).toEqual({ sandbox: null, sandbox_custom: null });

    const rCustom = await request(app, 'POST', '/projects', { name: 'CustomProj', rootPath: root, sandbox: 'custom' });
    expect(rCustom.status).toBe(200);
    expect(rCustom.json.project.sandbox).toBe('custom');
    expect(rCustom.json.project.sandboxCustom).toEqual({
      networkMode: 'host',
      network: { public: false, private: false, localRules: [] },
      masks: [],
    });
    const stored = getProject(db, rCustom.json.project.id);
    expect(stored?.sandbox).toBe('custom');
    expect(stored?.sandboxCustom?.networkMode).toBe('host');
  });

  it('POST /projects rejects sandboxCustom, remote+custom (with no host request), and invalid sandbox (no mkdir/clone)', async () => {
    const root = mkTmp();
    let hostRequests = 0;
    const hub = {
      isConnected: () => true,
      view: () => ({ state: 'connected', hello: { features: ['fs.mkdir'] } }),
      link: () => ({
        request: async () => { hostRequests += 1; return { exists: true, isDir: true, underRoots: true }; },
      }),
    };
    let cloneCalls = 0;
    const { app, db } = boot(hub, {
      hubRoots: () => [root],
      localClone: (async () => { cloneCalls += 1; }) as never,
    });
    const host = trustedHost(db, 'rem-create');

    const rCfg = await request(app, 'POST', '/projects', {
      name: 'NoCfg',
      rootPath: root,
      sandbox: 'custom',
      sandboxCustom: { networkMode: 'host', network: { public: false, private: false, localRules: [] }, masks: [] },
    });
    expect(rCfg.status).toBe(400);

    const rRem = await request(app, 'POST', '/projects', {
      name: 'RemCustom',
      rootPath: '/work/rem',
      remoteHostId: host.id,
      sandbox: 'custom',
    });
    expect(rRem.status).toBe(501);
    expect(rRem.json.code).toBe('node_update_required');
    expect(hostRequests).toBe(0);

    const missingDir = join(root, 'should-not-exist');
    const rBadMkdir = await request(app, 'POST', '/projects', {
      name: 'BadMkdir',
      rootPath: missingDir,
      createIfMissing: true,
      sandbox: 'bogus',
    });
    expect(rBadMkdir.status).toBe(400);
    expect(existsSync(missingDir)).toBe(false);

    const rBadClone = await request(app, 'POST', '/projects', {
      name: 'BadClone',
      rootPath: join(root, 'should-not-clone'),
      cloneUrl: 'https://example.com/repo.git',
      sandbox: 'bogus',
    });
    expect(rBadClone.status).toBe(400);
    expect(cloneCalls).toBe(0);
  });
});

describe('Phase 3a: remote-host custom file masks', () => {
  it('POST /projects accepts remote+custom when host advertises sandbox_masks, and 501s before clone/mkdir when missing', async () => {
    const rpcCalls: string[] = [];
    let hasMasks = false;
    const hub = {
      isConnected: () => true,
      view: () => ({
        state: 'connected',
        hello: { features: hasMasks ? ['fs.mkdir', 'sandbox', 'sandbox_masks'] : ['fs.mkdir', 'sandbox'] },
      }),
      link: () => ({
        request: async (m: string) => {
          rpcCalls.push(m);
          return { exists: true, isDir: true, underRoots: true };
        },
      }),
    };
    const { app, db } = boot(hub);
    const host = trustedHost(db, 'rem-3a');

    const rOld = await request(app, 'POST', '/projects', {
      name: 'RemOld',
      rootPath: '/work/rem-old',
      remoteHostId: host.id,
      cloneUrl: 'https://example.com/repo.git',
      sandbox: 'custom',
    });
    expect(rOld.status).toBe(501);
    expect(rOld.json.code).toBe('node_update_required');
    expect(rpcCalls).toEqual([]);

    hasMasks = true;
    const rOk = await request(app, 'POST', '/projects', {
      name: 'RemOk',
      rootPath: '/work/rem-ok',
      remoteHostId: host.id,
      sandbox: 'custom',
    });
    expect(rOk.status).toBe(200);
    expect(rOk.json.project.sandbox).toBe('custom');
    expect(rOk.json.project.sandboxCustom).toEqual({
      networkMode: 'host',
      network: { public: false, private: false, localRules: [] },
      masks: [],
    });
  });

  it('PATCH /projects/:id allows editing remote Custom masks while offline (D5), 400s controlled network, and 501s old nodes', async () => {
    let features: string[] = ['sandbox', 'sandbox_masks'];
    const hub = {
      isConnected: () => false,
      view: () => ({ state: 'disconnected', hello: { features } }),
      link: () => ({ request: async () => { throw new Error('offline'); } }),
    };
    const { app, db } = boot(hub);
    const host = trustedHost(db, 'rem-offline');
    const proj = createProject(db, { name: 'OffProj', rootPath: '/work/off', remoteHostId: host.id });

    // Offline host whose last-known hello has sandbox_masks → 200
    const rOk = await patch(app, `/projects/${proj.id}`, {
      sandbox: 'custom',
      sandboxCustom: {
        networkMode: 'host',
        network: { public: false, private: false, localRules: [] },
        masks: ['.env', 'secrets/'],
      },
    });
    expect(rOk.status).toBe(200);
    expect(rOk.json.project.sandboxCustom.masks).toEqual(['.env', 'secrets/']);

    // Controlled network on a 3a-only node (no sandbox_net) → 501 node_update_required
    const rCtrl = await patch(app, `/projects/${proj.id}`, {
      sandbox: 'custom',
      sandboxCustom: {
        networkMode: 'controlled',
        network: { public: false, private: false, localRules: [] },
        masks: ['.env'],
      },
    });
    expect(rCtrl.status).toBe(501);
    expect(rCtrl.json.code).toBe('node_update_required');

    // Outdated node without sandbox_masks → 501 when editing sandbox/sandboxCustom
    features = ['sandbox'];
    const rOld = await patch(app, `/projects/${proj.id}`, {
      sandbox: 'custom',
      sandboxCustom: {
        networkMode: 'host',
        network: { public: false, private: false, localRules: [] },
        masks: ['.env'],
      },
    });
    expect(rOld.status).toBe(501);
    expect(rOld.json.code).toBe('node_update_required');

    // Unrelated edits (name, rules, trustRepoConfig) still succeed on a stored Custom project with an outdated node
    expect((await patch(app, `/projects/${proj.id}`, { name: 'RenamedOff' })).status).toBe(200);
    expect((await patch(app, `/projects/${proj.id}`, { rules: 'Be careful.' })).status).toBe(200);
    expect((await patch(app, `/projects/${proj.id}`, { trustRepoConfig: true })).status).toBe(200);
  });

  it('POST /projects/:id/sandbox/masks/preview forwards to remote node, 409s offline, and 501s old nodes', async () => {
    let connected = true;
    let features: string[] = ['sandbox', 'sandbox_masks'];
    const calls: Array<{ m: string; p: unknown }> = [];
    const hub = {
      isConnected: () => connected,
      view: () => ({ state: connected ? 'connected' : 'disconnected', hello: { features } }),
      link: () => ({
        request: async (m: string, p?: unknown) => {
          calls.push({ m, p });
          return { maskedCount: 2, maskedFilesCount: 1, maskedDirsCount: 1, trackedMatches: ['.env'] };
        },
      }),
    };
    const { app, db } = boot(hub);
    const host = trustedHost(db, 'rem-prev');
    const proj = createProject(db, { name: 'RemPrev', rootPath: '/work/prev', remoteHostId: host.id });

    const rOk = await request(app, 'POST', `/projects/${proj.id}/sandbox/masks/preview`, { masks: ['.env', 'secrets/'] });
    expect(rOk.status).toBe(200);
    expect(rOk.json).toEqual({ maskedCount: 2, maskedFilesCount: 1, maskedDirsCount: 1, trackedMatches: ['.env'] });
    expect(calls[0]).toEqual({
      m: 'sandbox.masksPreview',
      p: { root: '/work/prev', masks: ['.env', 'secrets/'], projectName: 'RemPrev' },
    });

    features = ['sandbox'];
    const rOld = await request(app, 'POST', `/projects/${proj.id}/sandbox/masks/preview`, { masks: ['.env'] });
    expect(rOld.status).toBe(501);
    expect(rOld.json.code).toBe('node_update_required');

    features = ['sandbox', 'sandbox_masks'];
    connected = false;
    const rOff = await request(app, 'POST', `/projects/${proj.id}/sandbox/masks/preview`, { masks: ['.env'] });
    expect(rOff.status).toBe(409);
    expect(rOff.json.code).toBe('host_disconnected');
  });

  it('Phase 3b: PATCH allows remote controlled network when sandbox_net + netAvailable, skips hub-IP check, and POST network/test forwards to node', async () => {
    let connected = true;
    let features: string[] = ['sandbox', 'sandbox_masks', 'sandbox_net'];
    let netAvailable = true;
    const calls: Array<{ m: string; p: unknown }> = [];
    const hub = {
      isConnected: () => connected,
      view: () => ({
        state: connected ? 'connected' : 'disconnected',
        hello: { features, sandbox: { policy: 'allow' as const, available: true, netAvailable } },
      }),
      link: () => ({
        request: async (m: string, p?: unknown) => {
          calls.push({ m, p });
          return { allow: true, ip: '10.0.0.5', rule: 0 };
        },
      }),
    };
    const { app, db } = boot(hub);
    const host = trustedHost(db, 'rem-net');
    const proj = createProject(db, { name: 'RemNet', rootPath: '/work/remnet', remoteHostId: host.id });

    // Capable remote host accepts controlled network (even with a hub own IP rule — node enforces its own at connect)
    const rOk = await patch(app, `/projects/${proj.id}`, {
      sandbox: 'custom',
      sandboxCustom: {
        networkMode: 'controlled',
        network: { public: false, private: true, localRules: [{ dest: '10.0.0.5', ports: '8080' }] },
        masks: ['.env'],
      },
    });
    expect(rOk.status).toBe(200);
    expect(rOk.json.project.sandboxCustom.networkMode).toBe('controlled');

    // POST sandbox/network/test forwards to sandbox.netTest RPC
    const tOk = await request(app, 'POST', `/projects/${proj.id}/sandbox/network/test`, {
      network: { public: false, private: true, localRules: [{ dest: '10.0.0.5', ports: '8080' }] },
      host: 'db.lan',
      port: 8080,
      agentType: 'claude-code',
    });
    expect(tOk.status).toBe(200);
    expect(tOk.json).toEqual({ allow: true, ip: '10.0.0.5', rule: 0 });
    expect(calls[0]).toEqual({
      m: 'sandbox.netTest',
      p: {
        network: { public: false, private: true, localRules: [{ dest: '10.0.0.5', ports: '8080' }] },
        host: 'db.lan',
        port: 8080,
        agentType: 'claude-code',
      },
    });

    // netAvailable: false → 400 sandbox_net_unavailable on both PATCH and Test
    netAvailable = false;
    const rUnavail = await patch(app, `/projects/${proj.id}`, {
      sandbox: 'custom',
      sandboxCustom: {
        networkMode: 'controlled',
        network: { public: false, private: false, localRules: [] },
        masks: [],
      },
    });
    expect(rUnavail.status).toBe(400);
    expect(rUnavail.json.code).toBe('sandbox_net_unavailable');
    const tUnavail = await request(app, 'POST', `/projects/${proj.id}/sandbox/network/test`, {
      network: { public: false, private: false, localRules: [] }, host: 'example.com', port: 443,
    });
    expect(tUnavail.status).toBe(400);
    expect(tUnavail.json.code).toBe('sandbox_net_unavailable');

    // Missing sandbox_net → 501 node_update_required on Test
    netAvailable = true;
    features = ['sandbox', 'sandbox_masks'];
    const tOld = await request(app, 'POST', `/projects/${proj.id}/sandbox/network/test`, {
      network: { public: false, private: false, localRules: [] }, host: 'example.com', port: 443,
    });
    expect(tOld.status).toBe(501);
    expect(tOld.json.code).toBe('node_update_required');

    // Offline → 409 host_disconnected on Test
    features = ['sandbox', 'sandbox_masks', 'sandbox_net'];
    connected = false;
    const tOff = await request(app, 'POST', `/projects/${proj.id}/sandbox/network/test`, {
      network: { public: false, private: false, localRules: [] }, host: 'example.com', port: 443,
    });
    expect(tOff.status).toBe(409);
    expect(tOff.json.code).toBe('host_disconnected');
  });
});
