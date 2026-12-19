import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import express from 'express';
import type { Server } from 'http';
import { EventEmitter } from 'events';
import { mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { openDb, setDb, getDb } from '../db/index.js';
import { runMigrations } from '../db/migrate.js';
import { migrations } from '../db/migrations/index.js';
import { seedCatalogue, enableAllAgents, seedCommands, seedDefaultSettings } from '../db/seed.js';
import { catalogue } from '../catalogue.js';
import { registry } from '../registry.js';
import { createConversation, getConversation } from '../repositories/conversations.js';
import { createIsolatedProject } from '../repositories/isolated.js';
import { saveTemplate } from '../repositories/settings.js';
import { SessionManager } from '../sessionManager.js';
import { registerSpawnRoutes } from './spawn.js';
import { issueSpawnToken } from '../spawn/tokens.js';
import type { IsolatedSandboxLaunch } from '../sandbox/bwrap.js';
import type { NetBridge } from '../sandbox/netBridge.js';
import type { AgentAdapter } from '@tierwyn/shared';

let server: Server;
let base: string;
let mgr: SessionManager;
let parentId: string;
let projectId: string;
let dataDir: string;

function mountSpawnApp() {
  const app = express();
  app.use(express.json());
  registerSpawnRoutes(app, {
    getDb, sessionManager: mgr, isAuthed: () => false,
  });
  return app;
}

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'tierwyn-iso-sp-'));
  const db = openDb(':memory:');
  runMigrations(db, migrations);
  seedCatalogue(db); enableAllAgents(db); seedCommands(db); seedDefaultSettings(db);
  setDb(db);
  catalogue.load(db);
  const asst = createIsolatedProject(db, dataDir, { name: 'Research' });
  projectId = asst.id;
  saveTemplate(db, { name: 'iso-roster', roles: [
    { role: 'impl', profileId: 'claude-code:sonnet-4.6', when: 'x' },
    { role: 'ui', profileId: 'grok-build:grok-4.6', when: 'x' },
  ] });
  parentId = createConversation(db, { projectId: asst.id, title: 'root', templateName: 'iso-roster' }).id;
  mgr = new SessionManager({ broadcast: () => {} });
  const app = mountSpawnApp();
  await new Promise<void>((r) => { server = app.listen(0, () => r()); });
  const addr = server.address();
  base = `http://127.0.0.1:${(addr as { port: number }).port}`;
});

afterEach(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  rmSync(dataDir, { recursive: true, force: true });
});

function post(body: unknown) {
  const parent = (body as { parentConversationId?: string })?.parentConversationId ?? '';
  const auth = issueSpawnToken(parent, 'test-session');
  return fetch(`${base}/spawn`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${auth}` },
    body: JSON.stringify(body),
  });
}

describe('spawn from an isolated parent', () => {
  it('worktree → 400 isolated_worktree', async () => {
    const res = await post({
      parentConversationId: parentId,
      profileId: 'claude-code:sonnet-4.6',
      prompt: 'go',
      workdir: 'worktree',
      wait: false,
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'isolated_worktree' });
  });

  it('non-isolatable child profile → 400 isolated_profile', async () => {
    const res = await post({
      parentConversationId: parentId,
      profileId: 'grok-build:grok-4.6',
      prompt: 'go',
      wait: false,
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'isolated_profile' });
  });

  it('isolatable child stays in the parent isolated project', async () => {
    vi.spyOn(mgr, 'handlePrompt').mockResolvedValue('s1');
    const res = await post({
      parentConversationId: parentId,
      profileId: 'claude-code:sonnet-4.6',
      prompt: 'go',
      wait: false,
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { conversationId: string };
    expect(body.conversationId).toBeTruthy();
    const child = getConversation(getDb(), body.conversationId);
    expect(child?.projectId).toBe(projectId);
  });

  it('isolatable child session actually takes the isolated launch path', async () => {
    const close = vi.fn(async () => {});
    const launch: IsolatedSandboxLaunch = {
      spec: { space: '/ws', workspace: '/ws', agentType: 'claude-code', dummyHome: '/d', roProjects: [], proxySock: '/p', hubSock: '/h' },
      hubPort: 8788,
      forwarderPath: '/fwd.mjs',
    };
    const bridge: NetBridge = { proxySock: '/p', hubSock: '/h', runDir: '/r', close };
    const prepare = vi.fn(async () => ({ launch, bridge }));
    const captured: { isolated?: IsolatedSandboxLaunch }[] = [];
    registry.register('claude-code', (opts) => {
      captured.push(opts ?? {});
      const emitter = new EventEmitter();
      const adapter: AgentAdapter = {
        streamEvents() { return emitter; },
        async start() {},
        async sendPrompt() {
          emitter.emit('event', { type: 'status', payload: { status: 'done' }, sessionId: '', seq: 1, ts: Date.now() });
          emitter.emit('end');
        },
        async stop() { emitter.emit('end'); },
        async listSessions() { return []; },
        async loadSession() {},
        async listModels() { return []; },
      };
      return adapter;
    });
    mgr = new SessionManager({
      broadcast: () => {},
      dataDir,
      prepareAssistantLaunch: prepare,
    } as never);
    const app = mountSpawnApp();
    await new Promise<void>((r) => { server.close(() => { server = app.listen(0, () => r()); }); });
    const addr = server.address();
    base = `http://127.0.0.1:${(addr as { port: number }).port}`;

    const res = await post({
      parentConversationId: parentId,
      profileId: 'claude-code:sonnet-4.6',
      prompt: 'go',
      wait: false,
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { conversationId: string };
    expect(getConversation(getDb(), body.conversationId)?.projectId).toBe(projectId);
    await vi.waitFor(() => expect(prepare).toHaveBeenCalled());
    expect(prepare).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      conversationId: body.conversationId,
      project: expect.objectContaining({ id: projectId }),
    }));
    await vi.waitFor(() => expect(captured.length).toBeGreaterThan(0));
    expect(captured[0]?.isolated).toEqual(launch);
  });
});
