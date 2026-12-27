import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import express from 'express';
import type { Server } from 'http';
import { mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { EventEmitter } from 'events';
import { openDb, setDb, getDb } from '../db/index.js';
import { runMigrations } from '../db/migrate.js';
import { migrations } from '../db/migrations/index.js';
import { seedCatalogue, seedDefaultSettings, enableAllAgents } from '../db/seed.js';
import { catalogue } from '../catalogue.js';
import { registry } from '../registry.js';
import { createConversation } from '../repositories/conversations.js';
import { createProject } from '../repositories/projects.js';
import { createPendingHost, getRemoteHost } from '../repositories/remoteHosts.js';
import { ensureDefaultSuper } from '../repositories/super.js';
import { requireAuth } from '../auth/middleware.js';
import { registerSuperRoutes } from './super.js';
import * as lifecycle from '../super/lifecycle.js';
import { registerProjectMutationRoutes } from './projects.js';
import { registerRemoteHostRoutes, disconnectedHostView } from './remoteHosts.js';
import { SessionManager } from '../sessionManager.js';
import { issueSpawnToken, SUPER_CAPABILITIES } from '../spawn/tokens.js';
import type { AgentAdapter, RemoteHostRow, SuperAgentDto, SuperGrantDto } from '@tierwyn/shared';

let server: Server;
let base: string;
let dataDir: string;
const mockReap = vi.fn(async () => 0);
const mockStop = vi.fn(async () => ({ stopped: false }));
const mockInFlight = vi.fn(() => undefined);

beforeEach(async () => {
  mockReap.mockReset();
  mockStop.mockReset();
  mockInFlight.mockReset();
  mockInFlight.mockReturnValue(undefined);
  vi.spyOn(lifecycle, 'superSandboxReady').mockReturnValue({ ok: true });
  dataDir = mkdtempSync(join(tmpdir(), 'tierwyn-super-rt-'));
  const db = openDb(':memory:');
  runMigrations(db, migrations);
  seedDefaultSettings(db);
  seedCatalogue(db);
  enableAllAgents(db);
  setDb(db);
  catalogue.load(db);
  ensureDefaultSuper(db, dataDir);

  const app = express();
  app.use(express.json());
  const deps = {
    sessionManager: {
      inFlightSessionForConversation: mockInFlight,
      stopSession: mockStop,
      reapParkedSessions: mockReap,
    },
    broadcastAll: () => {},
  };
  registerSuperRoutes(app, { getDb, dataDir, ...deps });
  registerProjectMutationRoutes(app, getDb);
  registerRemoteHostRoutes(app, {
    db: getDb,
    hub: {
      view: (row: RemoteHostRow) => disconnectedHostView(row),
      disconnect: vi.fn(),
      refresh: vi.fn(async () => { throw new Error('not connected'); }),
      isConnected: () => false,
      link: () => { throw new Error('not connected'); },
    },
    onSuperExposureChanged: () => deps.sessionManager.reapParkedSessions('super', { all: true }),
  });

  await new Promise<void>((r) => { server = app.listen(0, '127.0.0.1', () => r()); });
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterEach(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  rmSync(dataDir, { recursive: true, force: true });
});

describe('super cookie routes', () => {
  it('PUT /super/grants on a system project is 409', async () => {
    const superAgent = ensureDefaultSuper(getDb(), dataDir);
    const res = await fetch(`${base}/super/grants`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectId: superAgent.projectId, level: 'observe' }),
    });
    expect(res.status).toBe(409);
    expect((await res.json() as { error: string }).error).toMatch(/system/);
  });

  it('Bearer-only PUT /super/grants is 401 when requireAuth is on', async () => {
    const app = express();
    app.use(express.json());
    app.use(requireAuth({
      disabled: false,
      configured: true,
      sessionSecret: 'unit-test-session-secret-value-32bytes',
      passwordHash: 'not-used',
      cookieSecure: false,
    }));
    registerSuperRoutes(app, {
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
      const r = await fetch(`http://127.0.0.1:${port}/super/grants`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
        body: JSON.stringify({ projectId: 'p', level: 'observe' }),
      });
      expect(r.status).toBe(401);
    } finally {
      await new Promise<void>((r) => authed.close(() => r()));
    }
  });

  it('GET /projects hides the Super project both while disabled and while enabled', async () => {
    const superAgent = ensureDefaultSuper(getDb(), dataDir);
    const hidden = await fetch(`${base}/projects`);
    expect(hidden.status).toBe(200);
    const hiddenIds = ((await hidden.json()) as { projects: { id: string }[] }).projects.map((p) => p.id);
    expect(hiddenIds).not.toContain(superAgent.projectId);

    const en = await fetch(`${base}/settings/super`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ profileId: 'claude-code:sonnet-4.6', enabled: true }),
    });
    expect(en.status).toBe(200);

    const afterEnable = await fetch(`${base}/projects`);
    const afterEnableIds = ((await afterEnable.json()) as { projects: { id: string }[] }).projects.map((p) => p.id);
    expect(afterEnableIds).not.toContain(superAgent.projectId);
  });

  it('POST /settings/super returns sandboxReady so the settings UI cannot crash on save', async () => {
    const res = await fetch(`${base}/settings/super`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ profileId: 'claude-code:sonnet-4.6' }),
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { sandboxReady?: { ok: boolean } };
    expect(body.sandboxReady).toEqual(expect.objectContaining({ ok: expect.any(Boolean) }));
  });

  it('PATCH /remote-hosts/:id {superAccess:true} persists and triggers a reap', async () => {
    const host = createPendingHost(getDb(), 'box', 'tok', Date.now() + 60_000);
    const res = await fetch(`${base}/remote-hosts/${host.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ superAccess: true }),
    });
    expect(res.status).toBe(200);
    expect(getRemoteHost(getDb(), host.id)?.superAccess).toBe(true);
    expect(mockReap).toHaveBeenCalled();
  });

  it('POST /settings/super {enabled:true} is 409 when the sandbox is not ready', async () => {
    vi.spyOn(lifecycle, 'superSandboxReady').mockReturnValue({ ok: false, reason: 'bwrap missing' });
    await fetch(`${base}/settings/super`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ profileId: 'claude-code:sonnet-4.6' }),
    });
    const get = await fetch(`${base}/settings/super`);
    expect(get.status).toBe(200);
    expect((await get.json() as { sandboxReady: { ok: boolean; reason?: string } }).sandboxReady).toEqual({
      ok: false,
      reason: 'bwrap missing',
    });
    const res = await fetch(`${base}/settings/super`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    });
    expect(res.status).toBe(409);
    expect((await res.json() as { code: string }).code).toBe('super_sandbox_unavailable');
  });

  it('POST /settings/super merges a masks-only client patch over stored settings', async () => {
    const full = await fetch(`${base}/settings/super`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        settings: {
          killSwitch: true,
          masks: ['secret/'],
          limits: { maxOpenRequests: 9, maxOpenPerProject: 2, maxProjectsPerCard: 5, maxSelfProposedPerDay: 10, quotaFloorPct: 85 },
          stuckTimeoutHours: 6,
          cardTtlHours: 24,
          continueWithinDays: 7,
        },
      }),
    });
    expect(full.status).toBe(200);

    // Exact SuperAgentSettings body for adding a mask (one field at a time).
    const res = await fetch(`${base}/settings/super`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ settings: { masks: ['secret/', '*.pem'] } }),
    });
    expect(res.status).toBe(200);
    const saved = (await res.json() as { super: SuperAgentDto }).super.settings;
    expect(saved.killSwitch).toBe(true);
    expect(saved.masks).toEqual(['secret/', '*.pem']);
    expect(saved.limits.maxOpenRequests).toBe(9);
    expect(saved.stuckTimeoutHours).toBe(6);
  });

  it('POST /settings/super saves rules, keeps them across other patches, and rejects oversize', async () => {
    const post = (settings: unknown) => fetch(`${base}/settings/super`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ settings }),
    });
    const rulesOf = async (r: Response) => (await r.json() as { super: SuperAgentDto }).super.settings.rules;
    expect(await rulesOf(await post({ rules: '  Be brief.  ' }))).toBe('Be brief.');
    expect(await rulesOf(await post({ masks: ['a/'] }))).toBe('Be brief.');
    expect((await post({ rules: 'x'.repeat(4097) })).status).toBe(400);
    expect((await post({ rules: 5 })).status).toBe(400);
    expect(await rulesOf(await post({ rules: '' }))).toBe('');
  });

  it('POST /settings/super rejects a null or non-claude-code profileId while enabled', async () => {
    const en = await fetch(`${base}/settings/super`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ profileId: 'claude-code:sonnet-4.6', enabled: true }),
    });
    expect(en.status).toBe(200);

    const empty = await fetch(`${base}/settings/super`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ profileId: null }),
    });
    expect(empty.status).toBe(400);
    expect((await empty.json() as { code: string }).code).toBe('super_profile_required');

    const other = await fetch(`${base}/settings/super`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ profileId: 'codex:whatever' }),
    });
    expect(other.status).toBe(400);
    expect((await other.json() as { code: string }).code).toBe('super_profile_required');

    const still = await fetch(`${base}/settings/super`);
    expect((await still.json() as { super: SuperAgentDto }).super.profileId).toBe('claude-code:sonnet-4.6');
  });

  it('POST /settings/super does not enable with an empty Default profile', async () => {
    const res = await fetch(`${base}/settings/super`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    });
    expect(res.status).toBe(400);
    expect((await res.json() as { code: string }).code).toBe('super_profile_required');
  });

  it('PUT /super/grants accepts the client {targetKind,targetId,level} body', async () => {
    const proj = createProject(getDb(), { name: 'App', rootPath: '/tmp/app' });
    const res = await fetch(`${base}/super/grants`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetKind: 'project', targetId: proj.id, level: 'observe' }),
    });
    expect(res.status).toBe(200);
    const grant = await res.json() as SuperGrantDto;
    expect(grant.targetId).toBe(proj.id);
    expect(grant.level).toBe('observe');
  });

  it('DELETE /super/grants/:id accepts a project id from the client', async () => {
    const proj = createProject(getDb(), { name: 'App', rootPath: '/tmp/app' });
    const put = await fetch(`${base}/super/grants`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectId: proj.id, level: 'request' }),
    });
    expect(put.status).toBe(200);

    const res = await fetch(`${base}/super/grants/${encodeURIComponent(proj.id)}`, { method: 'DELETE' });
    expect(res.status).toBe(204);

    const listed = await fetch(`${base}/super/grants`);
    expect(await listed.json()).toEqual([]);
  });

  it('DELETE /super/grants/:id still accepts a grant id', async () => {
    const proj = createProject(getDb(), { name: 'App', rootPath: '/tmp/app' });
    const put = await fetch(`${base}/super/grants`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectId: proj.id, level: 'observe' }),
    });
    expect(put.status).toBe(200);
    const grant = await put.json() as SuperGrantDto;

    const res = await fetch(`${base}/super/grants/${encodeURIComponent(grant.id)}`, { method: 'DELETE' });
    expect(res.status).toBe(204);
  });

  it('handlePrompt into a disabled Super project rejects with super_disabled', async () => {
    const superAgent = ensureDefaultSuper(getDb(), dataDir)!;
    const convId = superAgent.conversationId!;
    class BareAdapter implements AgentAdapter {
      private emitter = new EventEmitter();
      streamEvents() { return this.emitter; }
      async start() {}
      async sendPrompt() {}
      async stop() {}
      async listSessions() { return []; }
      async loadSession() {}
      async listModels() { return []; }
    }
    registry.register('claude-code', () => new BareAdapter());
    const sm = new SessionManager({ broadcast: () => {}, getDb } as never);
    await expect(sm.handlePrompt({
      projectId: superAgent.projectId,
      conversationId: convId,
      agent: 'claude-code',
      model: 'claude-sonnet',
      profileId: 'claude-code:sonnet-4.6',
      text: 'hi',
    })).rejects.toMatchObject({ code: 'super_disabled' });
  });
});
