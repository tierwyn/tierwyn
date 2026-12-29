import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import express from 'express';
import type { Server } from 'http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import { join } from 'path';
import { fileURLToPath } from 'url';
import { tmpdir } from 'os';
import { openDb, setDb, getDb } from '../db/index.js';
import { runMigrations } from '../db/migrate.js';
import { migrations } from '../db/migrations/index.js';
import { seedCatalogue, seedDefaultSettings, enableAllAgents } from '../db/seed.js';
import { catalogue } from '../catalogue.js';
import { requireAuth } from '../auth/middleware.js';
import { registerAssistantsRoutes } from './assistants.js';
import { registerProjectMutationRoutes } from './projects.js';
import { createProject, getProject } from '../repositories/projects.js';
import { createConversation } from '../repositories/conversations.js';
import { saveMemory, searchVisibleMemories } from '../repositories/memories.js';
import { issueSpawnToken, peekSpawnToken, SUPER_CAPABILITIES } from '../spawn/tokens.js';
import {
  ASSISTANT_TRIFECTA_CONFIRM,
  ISOLATION_DEFAULTS,
} from '@tierwyn/shared';
import * as isolatedLaunch from '../sandbox/isolatedLaunch.js';

let server: Server;
let base: string;
let dataDir: string;
const mockReap = vi.fn(async () => 0);
const mockStop = vi.fn(async () => ({ stopped: false }));
const mockInFlight = vi.fn(() => undefined);
const mockHelperCount = vi.fn(() => 0);
const mockBroadcast = vi.fn();
const mockLookup = vi.fn<(host: string) => Promise<string>>();

beforeEach(async () => {
  mockReap.mockReset();
  mockStop.mockReset();
  mockInFlight.mockReset();
  mockHelperCount.mockReset();
  mockBroadcast.mockReset();
  mockLookup.mockReset();
  mockInFlight.mockReturnValue(undefined);
  mockHelperCount.mockReturnValue(0);
  mockLookup.mockRejectedValue(Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' }));
  vi.spyOn(isolatedLaunch, 'isolatedSandboxReady').mockReturnValue({ ok: true });
  dataDir = mkdtempSync(join(tmpdir(), 'tierwyn-asst-rt-'));
  const db = openDb(':memory:');
  runMigrations(db, migrations);
  seedDefaultSettings(db);
  seedCatalogue(db);
  enableAllAgents(db);
  setDb(db);
  catalogue.load(db);

  const app = express();
  app.use(express.json());
  registerAssistantsRoutes(app, {
    getDb,
    dataDir,
    sessionManager: {
      inFlightSessionForConversation: mockInFlight,
      stopSession: mockStop,
      reapParkedSessions: mockReap,
      runningHelperCount: mockHelperCount,
    },
    broadcastAll: mockBroadcast,
    lookup: mockLookup,
  });
  registerProjectMutationRoutes(app, getDb);

  await new Promise<void>((r) => { server = app.listen(0, '127.0.0.1', () => r()); });
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterEach(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  rmSync(dataDir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

async function createAssistant(name = 'Research', extra: Record<string, unknown> = {}) {
  const res = await fetch(`${base}/assistants`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, ...extra }),
  });
  const body = await res.json() as {
    id?: string;
    rootPath?: string;
    conversationId?: string | null;
    enabled?: boolean;
    status?: string;
    conversationCount?: number;
    isolation?: { enabled?: boolean; idleResetMinutes?: number; compactAtTokens?: number; [k: string]: unknown };
    error?: string;
    code?: string;
  };
  return { res, body };
}

describe('POST /assistants', () => {
  it('creates an isolated project with server-assigned 0700 git space and default isolation', async () => {
    const { res, body } = await createAssistant('Research');
    expect(res.status).toBe(201);
    expect(body.id).toBeTruthy();
    expect(body.rootPath).toBe(join(dataDir, 'isolated', body.id!));
    expect(existsSync(join(body.rootPath!, '.git'))).toBe(true);
    expect(statSync(body.rootPath!).mode & 0o777).toBe(0o700);
    expect(body.isolation).toEqual(expect.objectContaining({
      network: ISOLATION_DEFAULTS.network,
      masks: ISOLATION_DEFAULTS.masks,
    }));
  });

  it('is 409 isolated_sandbox_unavailable when the sandbox is not ready', async () => {
    vi.spyOn(isolatedLaunch, 'isolatedSandboxReady').mockReturnValue({ ok: false, reason: 'bwrap missing' });
    const { res, body } = await createAssistant('Nope');
    expect(res.status).toBe(409);
    expect(body.code ?? body.error).toMatch(/isolated_sandbox_unavailable/);
  });
});

describe('GET /projects hides isolated; POST/PATCH/move refuse isolated', () => {
  it('GET /projects does not include the assistant', async () => {
    const { body } = await createAssistant('Research');
    const listed = await fetch(`${base}/projects`);
    expect(listed.status).toBe(200);
    const ids = ((await listed.json()) as { projects: { id: string }[] }).projects.map((p) => p.id);
    expect(ids).not.toContain(body.id);
  });

  it("POST /projects {kind:'isolated'} is 400", async () => {
    const res = await fetch(`${base}/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Nope', rootPath: '/tmp/nope', kind: 'isolated' }),
    });
    expect(res.status).toBe(400);
  });

  it('PATCH /projects/:id {rootPath} is 409 for isolated', async () => {
    const { body } = await createAssistant('Research');
    const res = await fetch(`${base}/projects/${body.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rootPath: '/tmp/elsewhere' }),
    });
    expect(res.status).toBe(409);
  });

  it('POST /projects/:id/move is 409 for isolated', async () => {
    const { body } = await createAssistant('Research');
    const res = await fetch(`${base}/projects/${body.id}/move`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rootPath: '/tmp/elsewhere' }),
    });
    expect(res.status).toBe(409);
  });
});

describe('PATCH /assistants/:id validate-then-write (I-1)', () => {
  it('rejects a bogus nested defaultProfileId without renaming', async () => {
    const { body: asst } = await createAssistant('Research');
    const res = await fetch(`${base}/assistants/${asst.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Renamed',
        isolation: { defaultProfileId: 'bogus' },
      }),
    });
    expect(res.status).toBe(400);
    expect((await res.json() as { error: string }).error).toBe('unknown_profile');
    const row = getProject(getDb(), asst.id!);
    expect(row?.name).toBe('Research');
    expect(row?.isolation?.defaultProfileId).not.toBe('bogus');
  });

  it('PATCH templateName reaches the inbox conversation sessions read', async () => {
    const { body } = await createAssistant();
    for (const templateName of ['team', null]) {
      await fetch(`${base}/assistants/${body.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ templateName }),
      });
      const row = getDb().prepare('SELECT template_name FROM conversations WHERE id = ?')
        .get(body.conversationId) as { template_name: string | null };
      expect(row.template_name).toBe(templateName);
    }
  });

  it('rejects an empty or overlong name without writing', async () => {
    const { body: asst } = await createAssistant('Research');
    const empty = await fetch(`${base}/assistants/${asst.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '   ' }),
    });
    expect(empty.status).toBe(400);
    expect((await empty.json() as { error: string }).error).toBe('invalid_name');
    expect(getProject(getDb(), asst.id!)?.name).toBe('Research');

    const long = await fetch(`${base}/assistants/${asst.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'x'.repeat(61) }),
    });
    expect(long.status).toBe(400);
    expect(getProject(getDb(), asst.id!)?.name).toBe('Research');
  });
});

describe('PATCH /assistants/:id isolation validation', () => {
  it('Local on with zero rules is 400 local_needs_rule', async () => {
    const { body } = await createAssistant('Research');
    const res = await fetch(`${base}/assistants/${body.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        isolation: { network: { public: false, private: true, localRules: [] } },
      }),
    });
    expect(res.status).toBe(400);
    expect((await res.json() as { error: string }).error).toBe('local_needs_rule');
  });

  it('rule dest 127.0.0.1 is 400 rule_blocked_dest', async () => {
    const { body } = await createAssistant('Research');
    const res = await fetch(`${base}/assistants/${body.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        isolation: {
          network: {
            public: false,
            private: true,
            localRules: [{ dest: '127.0.0.1', ports: '80' }],
          },
        },
      }),
    });
    expect(res.status).toBe(400);
    const j = await res.json() as { error: string; index?: number };
    expect(j.error).toBe('rule_blocked_dest');
    expect(j.index).toBe(0);
  });
});

describe('grants and trifecta confirm', () => {
  it('PUT grants rejects isolated and system targets; accepts a normal hub project', async () => {
    const { body: asst } = await createAssistant('Research');
    const { body: other } = await createAssistant('Other');
    const normal = createProject(getDb(), { name: 'Hub', rootPath: '/hub' });
    const system = getDb().prepare(
      "INSERT INTO projects (id, name, root_path, created_at, system) VALUES ('sys-1','Sys','/sys',?,1)",
    ).run(Date.now());
    void system;

    const badIso = await fetch(`${base}/assistants/${asst.id}/grants`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetProjectIds: [other.id] }),
    });
    expect(badIso.status).toBe(400);
    expect((await badIso.json() as { error: string }).error).toBe('bad_grant_target');

    const badSys = await fetch(`${base}/assistants/${asst.id}/grants`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetProjectIds: ['sys-1'] }),
    });
    expect(badSys.status).toBe(400);
    expect((await badSys.json() as { error: string }).error).toBe('bad_grant_target');

    const ok = await fetch(`${base}/assistants/${asst.id}/grants`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetProjectIds: [normal.id] }),
    });
    expect(ok.status).toBe(200);
    const grants = await ok.json() as { id: string; targetProjectId: string }[];
    expect(grants).toHaveLength(1);
    expect(grants[0]!.targetProjectId).toBe(normal.id);
  });

  it('public on + grants without confirm is 400 confirm_required; with confirm is 200', async () => {
    const { body: asst } = await createAssistant('Research');
    const normal = createProject(getDb(), { name: 'Hub', rootPath: '/hub' });
    await fetch(`${base}/assistants/${asst.id}/grants`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetProjectIds: [normal.id] }),
    });

    const noConfirm = await fetch(`${base}/assistants/${asst.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        isolation: { network: { public: true, private: false, localRules: [] } },
      }),
    });
    expect(noConfirm.status).toBe(400);
    expect((await noConfirm.json() as { error: string }).error).toBe('confirm_required');

    const withConfirm = await fetch(`${base}/assistants/${asst.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        isolation: { network: { public: true, private: false, localRules: [] } },
        confirm: ASSISTANT_TRIFECTA_CONFIRM,
      }),
    });
    expect(withConfirm.status).toBe(200);

    const { body: asst2 } = await createAssistant('Research2');
    await fetch(`${base}/assistants/${asst2.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        isolation: { network: { public: true, private: false, localRules: [] } },
      }),
    });
    const grantsNoConfirm = await fetch(`${base}/assistants/${asst2.id}/grants`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetProjectIds: [normal.id] }),
    });
    expect(grantsNoConfirm.status).toBe(400);
    expect((await grantsNoConfirm.json() as { error: string }).error).toBe('confirm_required');

    const grantsConfirm = await fetch(`${base}/assistants/${asst2.id}/grants`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetProjectIds: [normal.id], confirm: ASSISTANT_TRIFECTA_CONFIRM }),
    });
    expect(grantsConfirm.status).toBe(200);
  });

  it('adding grants while public is already on requires trifecta confirm (I-3)', async () => {
    const { body: asst } = await createAssistant('Research');
    const a = createProject(getDb(), { name: 'HubA', rootPath: '/hub-a' });
    const b = createProject(getDb(), { name: 'HubB', rootPath: '/hub-b' });
    await fetch(`${base}/assistants/${asst.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        isolation: { network: { public: true, private: false, localRules: [] } },
      }),
    });
    await fetch(`${base}/assistants/${asst.id}/grants`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetProjectIds: [a.id], confirm: ASSISTANT_TRIFECTA_CONFIRM }),
    });

    const widen = await fetch(`${base}/assistants/${asst.id}/grants`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetProjectIds: [a.id, b.id] }),
    });
    expect(widen.status).toBe(400);
    expect((await widen.json() as { error: string }).error).toBe('confirm_required');

    const ok = await fetch(`${base}/assistants/${asst.id}/grants`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        targetProjectIds: [a.id, b.id],
        confirm: ASSISTANT_TRIFECTA_CONFIRM,
      }),
    });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toHaveLength(2);
  });
});

describe('allowed sites with readable projects', () => {
  it('needs the typed confirm in both orders, saves, and never asks on removal', async () => {
    const { body: asst } = await createAssistant('Sites');
    const project = createProject(getDb(), { name: 'Hub', rootPath: '/hub' });
    const send = async (method: string, path: string, body: unknown) => {
      const res = await fetch(`${base}/assistants/${asst.id}${path}`, {
        method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      return { status: res.status, body: await res.json() as any };
    };
    const sites = (allowHosts: string[], extra = {}) => send('PATCH', '', { isolation: { network: { allowHosts } }, ...extra });
    const grant = (targetProjectIds: string[], extra = {}) => send('PUT', '/grants', { targetProjectIds, ...extra });
    const confirm = { confirm: ASSISTANT_TRIFECTA_CONFIRM };

    // site first, then project
    expect((await sites(['a.example.com'])).body.isolation.network.allowHosts).toEqual(['a.example.com']);
    expect((await grant([project.id])).body.error).toBe('confirm_required');
    expect((await grant([project.id], confirm)).status).toBe(200);
    // project first, then site
    expect((await sites(['a.example.com', 'b.example.com'])).body.error).toBe('confirm_required');
    expect((await sites(['a.example.com', 'b.example.com'], confirm)).status).toBe(200);
    // removal is free, and an unrelated save does not bring a site back
    expect((await sites([])).status).toBe(200);
    const after = await send('PATCH', '', { isolation: { idleResetMinutes: 5 } });
    expect(after.body.isolation.network.allowHosts).toBeUndefined();
  });

  it('a site is reaped in and out, survives an unrelated edit, and is what the network test allows', async () => {
    const { body: asst } = await createAssistant('SiteBot');
    const send = async (method: string, path: string, body: unknown) => (await fetch(`${base}/assistants/${asst.id}${path}`, {
      method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    })).json() as Promise<any>;
    const sites = (allowHosts: string[]) => send('PATCH', '', { isolation: { network: { allowHosts } } });
    const test = (host: string, port: number) => send('POST', '/network/test', { host, port });
    mockReap.mockClear();

    await sites(['a.example.com']);
    expect(mockReap).toHaveBeenCalledTimes(1);
    const kept = await send('PATCH', '', { isolation: { idleResetMinutes: 5 } });
    expect(kept.isolation.network.allowHosts).toEqual(['a.example.com']);
    expect(mockReap).toHaveBeenCalledTimes(1);

    mockLookup.mockResolvedValue('8.8.8.8');
    expect(await test('a.example.com', 443)).toMatchObject({ allow: true });
    expect(await test('a.example.com', 80)).toMatchObject({ allow: false });
    expect(await test('sub.a.example.com', 443)).toMatchObject({ allow: false });
    mockLookup.mockResolvedValue('192.168.1.5');
    expect(await test('a.example.com', 443)).toMatchObject({ allow: false });

    await sites([]);
    expect(mockReap).toHaveBeenCalledTimes(2);
    mockLookup.mockResolvedValue('8.8.8.8');
    expect(await test('a.example.com', 443)).toMatchObject({ allow: false });
  });
});

describe('archive wipe', () => {
  it('wipe:true empties the space (keeps .git) and memories, leaves conversations; wipe:false keeps both', async () => {
    const { body: asst } = await createAssistant('Research');
    const inboxId = asst.conversationId!;
    saveMemory(getDb(), {
      projectId: asst.id!,
      kind: 'fact',
      text: 'assistant-only note about vector databases',
      agent: null,
      conversationId: inboxId,
      now: Date.now(),
    });
    writeFileSync(join(asst.rootPath!, 'notes.md'), 'hello');
    mkdirSync(join(asst.rootPath!, 'scratch'), { recursive: true });

    const keep = await fetch(`${base}/assistants/${asst.id}/archive`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ wipe: false }),
    });
    expect(keep.status).toBe(200);
    expect(existsSync(join(asst.rootPath!, 'notes.md'))).toBe(true);
    expect(searchVisibleMemories(getDb(), asst.id!, ['vector'], 10).length).toBeGreaterThan(0);
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM conversations WHERE project_id = ?').get(asst.id) as { n: number }).toEqual({ n: 1 });

    await fetch(`${base}/assistants/${asst.id}/unarchive`, { method: 'POST' });

    const wipe = await fetch(`${base}/assistants/${asst.id}/archive`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ wipe: true }),
    });
    expect(wipe.status).toBe(200);
    expect(existsSync(join(asst.rootPath!, '.git'))).toBe(true);
    expect(existsSync(join(asst.rootPath!, 'notes.md'))).toBe(false);
    expect(existsSync(join(asst.rootPath!, 'scratch'))).toBe(false);
    expect(searchVisibleMemories(getDb(), asst.id!, ['vector'], 10)).toEqual([]);
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM conversations WHERE project_id = ?').get(asst.id) as { n: number }).toEqual({ n: 1 });
    expect(mockReap).toHaveBeenCalled();
  });

  it('reaps a live session before wiping files (Review Focus 5 / I-9)', async () => {
    const { body: asst } = await createAssistant('Research');
    const inboxId = asst.conversationId!;
    writeFileSync(join(asst.rootPath!, 'notes.md'), 'hello');
    const order: string[] = [];
    mockInFlight.mockImplementation((id) => {
      if (id === inboxId) {
        order.push('inFlight');
        return { id: 'live-sess' };
      }
      return undefined;
    });
    mockStop.mockImplementation(async () => {
      order.push('stop');
      return { stopped: true };
    });
    mockReap.mockImplementation(async () => {
      order.push('reap');
      return 0;
    });

    const wipe = await fetch(`${base}/assistants/${asst.id}/archive`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ wipe: true }),
    });
    expect(wipe.status).toBe(200);
    expect(existsSync(join(asst.rootPath!, 'notes.md'))).toBe(false);
    expect(order.slice(0, 3)).toEqual(['inFlight', 'stop', 'reap']);
    expect(mockStop).toHaveBeenCalledWith('live-sess', expect.objectContaining({ initiatedBy: 'system' }));
  });
});

describe('PATCH an Assistant already over the mask limits', () => {
  it('allows other edits and removals, but no new masks', async () => {
    const { body: asst } = await createAssistant('Research');
    const masks = Array.from({ length: 70 }, (_, i) => `m${i}`);
    const row = getDb().prepare('SELECT isolation FROM projects WHERE id = ?').get(asst.id) as { isolation: string };
    getDb().prepare('UPDATE projects SET isolation = ? WHERE id = ?')
      .run(JSON.stringify({ ...JSON.parse(row.isolation), masks }), asst.id);
    const send = async (body: unknown) => (await fetch(`${base}/assistants/${asst.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })).status;
    expect(await send({ enabled: false })).toBe(200);
    expect(await send({ isolation: { network: { public: false } } })).toBe(200);
    expect(await send({ isolation: { masks: masks.slice(1) } })).toBe(200);
    expect(await send({ isolation: { masks: [...masks.slice(2), 'new'] } })).toBe(400);
    const after = getDb().prepare('SELECT isolation FROM projects WHERE id = ?').get(asst.id) as { isolation: string };
    expect(JSON.parse(after.isolation).masks).toHaveLength(69);
  });
});

describe('cookie-only', () => {
  it('Bearer-only requests to /assistants are 401 when requireAuth is on', async () => {
    const app = express();
    app.use(express.json());
    app.use(requireAuth({
      disabled: false,
      configured: true,
      sessionSecret: 'unit-test-session-secret-value-32bytes',
      passwordHash: 'not-used',
      cookieSecure: false,
    }));
    registerAssistantsRoutes(app, {
      getDb,
      dataDir,
      sessionManager: {
        inFlightSessionForConversation: () => undefined,
        stopSession: mockStop,
        reapParkedSessions: mockReap,
      },
      broadcastAll: () => {},
    });
    const authed = app.listen(0);
    const port = (authed.address() as { port: number }).port;
    try {
      const tok = issueSpawnToken('c', 's', SUPER_CAPABILITIES);
      const id = '11111111-1111-4111-8111-111111111111';
      for (const [method, path] of [
        ['GET', '/assistants'],
        ['POST', '/assistants'],
        ['GET', '/assistants/network/suggestions'],
        ['GET', '/assistants/adapters'],
        ['GET', '/settings/assistants'],
        ['POST', '/settings/assistants'],
        ['PATCH', `/assistants/${id}`],
        ['GET', `/assistants/${id}/grants`],
        ['PUT', `/assistants/${id}/grants`],
        ['DELETE', `/assistants/${id}/grants/${id}`],
        ['POST', `/assistants/${id}/archive`],
        ['POST', `/assistants/${id}/unarchive`],
        ['POST', `/assistants/${id}/restart`],
        ['DELETE', `/assistants/${id}`],
        ['GET', `/assistants/${id}/usage`],
        ['POST', `/assistants/${id}/network/test`],
      ] as const) {
        const r = await fetch(`http://127.0.0.1:${port}${path}`, {
          method,
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
          body: ['POST', 'PATCH', 'PUT'].includes(method) ? JSON.stringify({ name: 'X', targetProjectIds: [] }) : undefined,
        });
        expect(r.status, `${method} ${path}`).toBeGreaterThanOrEqual(401);
        expect(r.status, `${method} ${path}`).toBeLessThan(500);
        expect([401, 403]).toContain(r.status);
      }
    } finally {
      await new Promise<void>((r) => authed.close(() => r()));
    }
  });

  it('mounts registerAssistantsRoutes after requireAuth in index.ts (I-9)', () => {
    const src = readFileSync(fileURLToPath(new URL('../index.ts', import.meta.url)), 'utf8');
    const auth = src.indexOf('app.use(requireAuth');
    const asst = src.indexOf('registerAssistantsRoutes(app');
    expect(auth).toBeGreaterThan(-1);
    expect(asst).toBeGreaterThan(auth);
  });
});

describe('POST /assistants/:id/network/test', () => {
  async function withNasRule() {
    const { body: asst } = await createAssistant('Research');
    await fetch(`${base}/assistants/${asst.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        isolation: {
          network: { public: false, private: true, localRules: [{ dest: 'nas.lan', ports: '5000' }] },
        },
      }),
    });
    return asst.id!;
  }

  it('injected lookup: nas.lan → public IP is denied (Review Focus 1 / I-9)', async () => {
    const id = await withNasRule();
    mockLookup.mockResolvedValueOnce('8.8.8.8');
    const res = await fetch(`${base}/assistants/${id}/network/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ host: 'nas.lan', port: 5000 }),
    });
    expect(res.status).toBe(200);
    const j = await res.json() as { allow: boolean; reason?: string };
    expect(j.allow).toBe(false);
    expect(j.reason).toBe('public_off');
  });

  it('injected lookup: nas.lan → private IP is allowed on rule 0 (I-9)', async () => {
    const id = await withNasRule();
    mockLookup.mockResolvedValueOnce('10.9.9.50');
    const res = await fetch(`${base}/assistants/${id}/network/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ host: 'nas.lan', port: 5000 }),
    });
    expect(res.status).toBe(200);
    const j = await res.json() as { allow: boolean; rule?: number };
    expect(j.allow).toBe(true);
    expect(j.rule).toBe(0);
  });
});

describe('POST /settings/assistants', () => {
  it('ignores a non-boolean killSwitch instead of turning it off (N-3)', async () => {
    const on = await fetch(`${base}/settings/assistants`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ killSwitch: true }),
    });
    expect(on.status).toBe(200);
    expect((await on.json() as { global: { killSwitch: boolean } }).global.killSwitch).toBe(true);

    const junk = await fetch(`${base}/settings/assistants`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ killSwitch: 'yes' }),
    });
    expect(junk.status).toBe(200);
    expect((await junk.json() as { global: { killSwitch: boolean } }).global.killSwitch).toBe(true);
  });
});

describe('single inbox, enabled toggle, and timing settings', () => {
  it('POST /assistants creates inbox conversationId and returns enabled=true', async () => {
    const { res, body } = await createAssistant('InboxBot');
    expect(res.status).toBe(201);
    expect(body.conversationId).toBeTruthy();
    expect(body.enabled).toBe(true);
    expect(body.status).toBe('ready');
    expect(body.conversationCount).toBe(1);
    expect(body.isolation?.enabled).toBe(true);
    expect(body.isolation?.idleResetMinutes).toBe(60);

    const list = await fetch(`${base}/assistants`).then((r) => r.json()) as {
      assistants: Array<{ id: string; conversationId: string | null; enabled: boolean }>;
    };
    expect(list.assistants).toHaveLength(1);
    expect(list.assistants[0]!.conversationId).toBe(body.conversationId);
    expect(list.assistants[0]!.enabled).toBe(true);
  });

  it('PATCH /assistants/:id enabled=false sets status disabled and reaps sessions; re-enabling restores ready', async () => {
    const { body: asst } = await createAssistant('ToggleBot');
    mockReap.mockClear();

    const offRes = await fetch(`${base}/assistants/${asst.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });
    expect(offRes.status).toBe(200);
    const off = await offRes.json() as { enabled: boolean; status: string; isolation: { enabled: boolean } };
    expect(off.enabled).toBe(false);
    expect(off.isolation.enabled).toBe(false);
    expect(off.status).toBe('disabled');
    expect(mockReap).toHaveBeenCalledWith(asst.conversationId, { all: true });

    const onRes = await fetch(`${base}/assistants/${asst.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    });
    expect(onRes.status).toBe(200);
    const on = await onRes.json() as { enabled: boolean; status: string };
    expect(on.enabled).toBe(true);
    expect(on.status).toBe('ready');
  });

  it('PATCH /assistants/:id does not reap/stop a live turn for timing-only or re-enable edits (I3)', async () => {
    const { body: asst } = await createAssistant('LiveBot');
    mockReap.mockClear();
    mockStop.mockClear();

    const timingRes = await fetch(`${base}/assistants/${asst.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idleResetMinutes: 90, compactAtTokens: 50_000 }),
    });
    expect(timingRes.status).toBe(200);
    expect(mockStop).not.toHaveBeenCalled();
    expect(mockReap).not.toHaveBeenCalled();

    const reEnableRes = await fetch(`${base}/assistants/${asst.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    });
    expect(reEnableRes.status).toBe(200);
    expect(mockStop).not.toHaveBeenCalled();
    expect(mockReap).not.toHaveBeenCalled();

    // Changing a security/network field still reaps
    const netRes = await fetch(`${base}/assistants/${asst.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ isolation: { network: { public: true, private: false, localRules: [] } } }),
    });
    expect(netRes.status).toBe(200);
    expect(mockReap).toHaveBeenCalledWith(asst.conversationId, { all: true });
  });

  it('PATCH /assistants/:id persists idleResetMinutes and compactAtTokens (and clears compactAtTokens on null)', async () => {
    const { body: asst } = await createAssistant('TimingBot');

    const setRes = await fetch(`${base}/assistants/${asst.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idleResetMinutes: 15, compactAtTokens: 45_000 }),
    });
    expect(setRes.status).toBe(200);
    const set = await setRes.json() as { isolation: { idleResetMinutes: number; compactAtTokens?: number } };
    expect(set.isolation.idleResetMinutes).toBe(15);
    expect(set.isolation.compactAtTokens).toBe(45_000);

    const clearRes = await fetch(`${base}/assistants/${asst.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ compactAtTokens: null }),
    });
    expect(clearRes.status).toBe(200);
    const cleared = await clearRes.json() as { isolation: { idleResetMinutes: number; compactAtTokens?: number } };
    expect(cleared.isolation.idleResetMinutes).toBe(15);
    expect(cleared.isolation.compactAtTokens).toBeUndefined();
  });

  it('POST /assistants/:id/restart reaps the assistant sessions without changing settings', async () => {
    const { body: asst } = await createAssistant('RestartBot', {
      isolation: { network: { private: true, localRules: [{ dest: '192.168.1.50', ports: '8080' }] } },
    });
    mockReap.mockClear();

    const res = await fetch(`${base}/assistants/${asst.id}/restart`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(200);
    const restarted = await res.json() as { id: string; isolation: { network: { private: boolean; localRules: unknown[] } } };
    expect(restarted.id).toBe(asst.id);
    expect(restarted.isolation.network.private).toBe(true);
    expect(restarted.isolation.network.localRules).toHaveLength(1);
    expect(mockReap).toHaveBeenCalledWith(asst.conversationId, { all: true });
  });

  it('POST /assistants/:id/restart requires confirmation before stopping a live session', async () => {
    const { body: asst } = await createAssistant('LiveRestartBot');
    mockInFlight.mockReturnValue({ id: 'live-session' });
    mockStop.mockClear();
    mockReap.mockClear();

    const blocked = await fetch(`${base}/assistants/${asst.id}/restart`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(blocked.status).toBe(400);
    expect(await blocked.json()).toEqual(expect.objectContaining({ code: 'confirm_required' }));
    expect(mockStop).not.toHaveBeenCalled();
    expect(mockReap).not.toHaveBeenCalled();

    const confirmed = await fetch(`${base}/assistants/${asst.id}/restart`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirm: true }),
    });
    expect(confirmed.status).toBe(200);
    expect(mockStop).toHaveBeenCalledWith('live-session', { initiatedBy: 'system' });
    expect(mockReap).toHaveBeenCalledWith(asst.conversationId, { all: true });
  });

  const restart = (id: string, body: unknown) => fetch(`${base}/assistants/${id}/restart`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  it('restart needs no confirmation for a parked session, but does while its helpers run', async () => {
    const { body: asst } = await createAssistant('ParkedBot');
    // Parked: the session manager still holds it, but no turn is in flight.
    const parked = await restart(asst.id!, {});
    expect(parked.status).toBe(200);
    expect((await parked.json() as { status: string }).status).toBe('ready');
    expect(mockReap).toHaveBeenCalledWith(asst.conversationId, { all: true });

    mockReap.mockClear();
    mockHelperCount.mockReturnValue(1);
    expect((await restart(asst.id!, {})).status).toBe(400);
    expect(mockReap).not.toHaveBeenCalled();
    expect((await restart(asst.id!, { confirm: true })).status).toBe(200);
  });

  it('restart accepts only a boolean confirmation', async () => {
    const { body: asst } = await createAssistant('StrictBot');
    mockInFlight.mockReturnValue({ id: 'live-session' });
    for (const confirm of ['true', 1, {}]) {
      const res = await restart(asst.id!, { confirm });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual(expect.objectContaining({ code: 'confirm_required' }));
    }
    expect(mockStop).not.toHaveBeenCalled();
  });

  it('restart is 404 for unknown and ordinary projects', async () => {
    const plain = createProject(getDb(), { name: 'Plain', rootPath: dataDir });
    for (const id of ['missing', plain.id]) expect((await restart(id, { confirm: true })).status).toBe(404);
    expect(mockReap).not.toHaveBeenCalled();
  });

  it('restart reaps every conversation, revokes their tokens, and tells clients', async () => {
    const { body: asst } = await createAssistant('ThreadsBot');
    const thread = createConversation(getDb(), { projectId: asst.id!, title: 'Thread' });
    const ids = [asst.conversationId!, thread.id];
    const tokens = ids.map((id) => issueSpawnToken(id, `s-${id}`));
    mockBroadcast.mockClear();

    expect((await restart(asst.id!, {})).status).toBe(200);
    for (const id of ids) expect(mockReap).toHaveBeenCalledWith(id, { all: true });
    for (const token of tokens) expect(peekSpawnToken(token)).toBeUndefined();
    expect(mockBroadcast).toHaveBeenCalledWith({ type: 'conversations_changed', projectIds: [asst.id] });
  });
});

describe('delete does not take the hub down', () => {
  it('calls runningHelperCount as a method of the session manager', async () => {
    const { body } = await createAssistant();
    mockHelperCount.mockImplementation(function (this: { stopSession?: unknown } | undefined) {
      if (!this?.stopSession) throw new TypeError('detached call');
      return 0;
    });
    const res = await fetch(`${base}/assistants/${body.id}`, { method: 'DELETE' });
    expect(res.status).toBe(200);
  });

  it('answers 500 on an unexpected error instead of leaving an unhandled rejection', async () => {
    const { body } = await createAssistant();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mockHelperCount.mockImplementation(() => { throw new TypeError('boom'); });
    const res = await fetch(`${base}/assistants/${body.id}`, { method: 'DELETE' });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'internal error' });
  });
});
