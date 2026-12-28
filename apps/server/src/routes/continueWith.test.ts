import { describe, it, expect, vi, afterEach } from 'vitest';
import { EventEmitter } from 'events';
import express from 'express';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import Database from 'better-sqlite3';
import type { AgentAdapter, SpawnMarker } from '@tierwyn/shared';
import { runMigrations } from '../db/migrate.js';
import { migrations } from '../db/migrations/index.js';
import { seedCatalogue, seedDefaultSettings, enableAllAgents } from '../db/seed.js';
import { setDb } from '../db/index.js';
import { catalogue } from '../catalogue.js';
import { registry } from '../registry.js';
import { requireAuth } from '../auth/middleware.js';
import { createProject } from '../repositories/projects.js';
import { createConversation } from '../repositories/conversations.js';
import { createSession } from '../repositories/sessions.js';
import { appendEvent } from '../repositories/events.js';
import { createSpawnEdge } from '../repositories/spawnEdges.js';
import { getCompactionSettings, updateCompactionSettings, saveTemplate } from '../repositories/settings.js';
import { autoResumeAttempt, closeAutoResumeEpisode, listPendingTimers } from '../repositories/conversationTimers.js';
import { createAutoResume } from '../schedules/autoResume.js';
import { createUsageLimitWatcher } from '../schedules/usageLimitWatcher.js';
import { createConversationTimerSweep } from '../schedules/conversationTimerSweep.js';
import { SessionManager } from '../sessionManager.js';
import { registerContinueWithRoutes } from './continueWith.js';

const A = 'claude-code:opus-4.8';
const B = 'claude-code:haiku-4.5';

function boot() {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db, migrations);
  seedCatalogue(db);
  enableAllAgents(db);
  seedDefaultSettings(db);
  setDb(db);
  catalogue.load(db);
  const project = createProject(db, { name: 'P', rootPath: '/tmp/proj' });
  const conversationId = createConversation(db, { projectId: project.id, title: 'C' }).id;
  return { db, project, conversationId };
}

let server: Server | undefined;
afterEach(async () => {
  if (server) await new Promise((r) => server!.close(r));
  server = undefined;
});

async function serve(app: express.Express) {
  server = app.listen(0);
  await new Promise((r) => server!.once('listening', r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** A conversation with a current limit notice on A and B as the chat fallback. */
async function routes(busy = false) {
  const { db, conversationId } = boot();
  updateCompactionSettings(db, { chatFallbackProfileIds: [B] });
  const agent = db.prepare('SELECT agent_id FROM agent_models WHERE id = ?').get(A) as { agent_id: string };
  createSession(db, { id: 's1', conversationId, agentId: agent.agent_id, agentModelId: A });
  const marker: SpawnMarker = {
    kind: 'usage_limit', childConversationId: '', text: 'limit',
    usageLimit: { profileId: A, label: 'Opus', outcome: 'manual' },
  };
  appendEvent(db, {
    sessionId: 's1', type: 'message', payload: { chunk: 'limit', spawnMarker: marker }, sender: 'system', seq: 1, ts: 1,
  });
  const auto = createAutoResume({
    getDb: () => db,
    getSettings: () => getCompactionSettings(db),
    probeUsageCard: async () => ({ id: 'c', label: 'c', installed: true, ok: true, groups: [{ id: 'd', label: 'd', fiveHourPct: 1 }] }),
    isAgentInstalled: () => true,
    remoteHostView: () => undefined,
    isBusy: () => busy,
    recordMarker: () => {},
    notify: () => {},
  });
  const app = express();
  app.use(express.json());
  const broadcast = vi.fn();
  registerContinueWithRoutes(app, { getDb: () => db, auto, broadcast });
  const url = await serve(app);
  const post = (body: unknown, id = conversationId, headers: Record<string, string> = {}) =>
    fetch(`${url}/conversations/${id}/continue`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
    });
  const get = (id = conversationId, headers: Record<string, string> = {}) =>
    fetch(`${url}/conversations/${id}/continue-options`, { headers });
  return { db, conversationId, post, get, broadcast };
}

describe('continue-with routes', () => {
  it('lists options and schedules exactly one row, ignoring extra fields', async () => {
    const t = await routes();
    const list = await (await t.get()).json();
    expect(list.options.map((o: { profileId: string }) => o.profileId)).toEqual([B]);
    const res = await t.post({ profileId: B, text: 'CLIENT-TEXT' });
    expect(res.status).toBe(202);
    const rows = listPendingTimers(t.db, t.conversationId);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.prompt).not.toContain('CLIENT-TEXT');
    expect(await res.json()).toEqual({ ok: true, timerId: rows[0]!.id });
    expect(t.db.prepare('SELECT profile_id FROM draft_prompts WHERE conversation_id = ?').get(t.conversationId))
      .toEqual({ profile_id: B });
    expect(t.broadcast).toHaveBeenCalledWith(t.conversationId, expect.objectContaining({ type: 'draft_updated', profileId: B }));
  });

  it('refuses a Bearer on both routes', async () => {
    const t = await routes();
    const auth = { authorization: 'Bearer x' };
    expect((await t.get(undefined, auth)).status).toBe(403);
    expect((await t.post({ profileId: B }, undefined, auth)).status).toBe(403);
  });

  it('400 / 404 / 409', async () => {
    const t = await routes();
    expect((await t.get('nope')).status).toBe(404);
    expect((await t.post({ profileId: B }, 'nope')).status).toBe(404);
    expect((await t.post({})).status).toBe(400);
    expect((await t.post({ profileId: 'codex:gpt-5.5' })).status).toBe(400);
    await new Promise((r) => server!.close(r));
    const busy = await routes(true);
    expect((await busy.post({ profileId: B })).status).toBe(409);
  });

  it('401 without a cookie when mounted behind requireAuth', async () => {
    const app = express();
    app.use(requireAuth({ disabled: false, configured: true, sessionSecret: 'x'.repeat(32), cookieSecure: false } as never));
    registerContinueWithRoutes(app, { getDb: () => { throw new Error('unreached'); }, auto: {} as never, broadcast: () => {} });
    const url = await serve(app);
    expect((await fetch(`${url}/conversations/a/continue-options`)).status).toBe(401);
    expect((await fetch(`${url}/conversations/a/continue`, { method: 'POST' })).status).toBe(401);
  });
});

describe('auto-resume end to end', () => {
  it('limit → timer → resume on B → parent gets one result', async () => {
    const { db, project, conversationId: parentId } = boot();
    saveTemplate(db, { name: 't', roles: [{ role: 'impl', profileId: A, when: 'w', fallbackProfileIds: [B] }] });
    db.prepare('UPDATE conversations SET template_name = ? WHERE id = ?').run('t', parentId);
    const childId = createConversation(db, { projectId: project.id, title: 'Kid', parentConversationId: parentId }).id;
    createSpawnEdge(db, {
      parentConversationId: parentId, childConversationId: childId, role: 'impl', profileId: A, notifyParent: true,
    });

    const sent: Array<{ model: string; text: string }> = [];
    registry.register('claude-code', () => {
      const emitter = new EventEmitter();
      let model = '';
      return {
        streamEvents: () => emitter,
        start: async (cfg: { model: string }) => { model = cfg.model; },
        sendPrompt: async (text: string) => {
          sent.push({ model, text });
          const done = (chunk: string) => [
            { type: 'message', payload: { chunk, final: true } }, { type: 'status', payload: { status: 'done' } },
          ];
          const events = text.endsWith('ORIGINAL-TASK')
            ? [{ type: 'error', payload: { message: "You've hit your usage limit" } }, { type: 'status', payload: { status: 'error' } }]
            : done(text.includes('Continue the task from where it stopped') ? 'RESUMED-RESULT: the task is complete.' : 'ack');
          let seq = 1;
          for (const e of events) emitter.emit('event', { ...e, sessionId: '', seq: seq++, ts: Date.now() });
          emitter.emit('end');
        },
        stop: async () => {}, listSessions: async () => [], loadSession: async () => {}, listModels: async () => [],
        nativeSessionId: 'native',
      } as unknown as AgentAdapter;
    });
    const mgr = new SessionManager({ broadcast: () => {} });
    const settle = () => new Promise((r) => setTimeout(r, 100));
    const limitedModel = catalogue.getProfile(A)!.model;
    const auto = createAutoResume({
      getDb: () => db,
      getSettings: () => getCompactionSettings(db),
      random: () => 0,
      probeUsageCard: async (_a, model) => ({
        id: 'c', label: 'c', installed: true, ok: true,
        groups: [{ id: 'd', label: 'd', fiveHourPct: model === limitedModel ? 100 : 1 }],
      }),
      isAgentInstalled: () => true,
      remoteHostView: () => undefined,
      isBusy: (id) => !!mgr.inFlightSessionForConversation(id) || mgr.hasPendingSteerWork(id),
      recordMarker: (id, m) => mgr.recordSpawnMarker(id, m),
      notify: () => {},
    });
    const watcher = createUsageLimitWatcher({
      getDb: () => db,
      probeCard: async () => ({ id: 'c', label: 'c', installed: true, ok: true, groups: [{ id: 'd', label: 'd', fiveHourPct: 100 }] }),
      notify: vi.fn(),
      onLimited: auto.onLimited,
      onRecovered: (id) => closeAutoResumeEpisode(db, id),
    });
    mgr.setUsageWatcher({ arm: watcher.arm, succeeded: (id) => closeAutoResumeEpisode(db, id) });

    const model = catalogue.getProfile(A)!.model;
    await mgr.handlePrompt({
      projectId: project.id, conversationId: parentId, agent: 'claude-code', model, profileId: A, text: 'PARENT',
    });
    await mgr.handlePrompt({
      projectId: project.id, conversationId: childId, agent: 'claude-code', model, profileId: A,
      text: 'ORIGINAL-TASK', source: 'parent_message', subagent: { replyTo: parentId, childConversationId: childId, role: 'impl' },
    });
    await settle();
    await watcher.drainLayer2(Date.now());
    expect(listPendingTimers(db, childId).map((t) => t.profileId)).toEqual([B]);

    const sweep = createConversationTimerSweep({
      getDb: () => db,
      handlePrompt: (input) => mgr.handlePrompt(input),
      reapParked: (id) => mgr.reapParkedSessions(id, { all: true }),
      onAutoResumeFailed: auto.deliveryFailed,
    });
    await sweep(Date.now() + 2 * 60_000);
    await settle();
    await settle();

    const resumed = sent.filter((s) => s.text.includes('reached its usage limit. Continue the task'));
    expect(resumed.map((s) => s.model)).toEqual([catalogue.getProfile(B)!.model]);
    expect(sent.filter((s) => s.text.endsWith('ORIGINAL-TASK'))).toHaveLength(1);
    expect(sent.filter((s) => s.text.includes('RESUMED-RESULT: the task is complete.'))).toHaveLength(1);
    expect(autoResumeAttempt(db, childId)).toBe(0);
  });
});
