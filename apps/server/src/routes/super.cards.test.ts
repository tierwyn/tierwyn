import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import express from 'express';
import type { Server } from 'http';
import { mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { openDb, setDb, getDb } from '../db/index.js';
import { runMigrations } from '../db/migrate.js';
import { migrations } from '../db/migrations/index.js';
import { seedCatalogue, seedDefaultSettings, enableAllAgents } from '../db/seed.js';
import { catalogue } from '../catalogue.js';
import { createProject } from '../repositories/projects.js';
import { createConversation } from '../repositories/conversations.js';
import { createSession } from '../repositories/sessions.js';
import { appendEvent } from '../repositories/events.js';
import { ensureDefaultSuper, upsertGrant, deleteGrant, updateSuper, listGrants } from '../repositories/super.js';
import {
  createCard,
  getCard,
  getRequest,
  listCards,
  listRequests,
  transitionRequest,
} from '../repositories/superRequests.js';
import { requireAuth } from '../auth/middleware.js';
import { registerSuperRoutes, type SuperRouteDeps } from './super.js';
import { registerSuperAgentRoutes, type SuperAgentRouteDeps } from './superAgent.js';
import { createPendingHost, updateRemoteHost } from '../repositories/remoteHosts.js';
import type { AgentProfile, RemoteHostView } from '@tierwyn/shared';
import { setSuperEnabled } from '../super/lifecycle.js';
import { computeNeedsYou } from '../needsYou/compute.js';
import { issueSpawnToken, SUPER_CAPABILITIES } from '../spawn/tokens.js';
import type { WorkRequestDraft } from '@tierwyn/shared';

const PROFILE_ID = 'claude-code:sonnet-4.6';
const OPERATOR_TEXT = 'please fix the flaky login test in Alpha';

let server: Server;
let base: string;
let dataDir: string;
let superId: string;
let projectA: string;
let convSuper: string;
let convA: string;
let dispatch: ReturnType<typeof vi.fn>;
let poke: ReturnType<typeof vi.fn>;
let deliver: ReturnType<typeof vi.fn>;

function draft(over: Partial<WorkRequestDraft> = {}): WorkRequestDraft {
  return {
    projectId: over.projectId ?? projectA,
    mode: over.mode ?? 'new',
    goal: over.goal ?? 'fix the flaky login test',
    intentQuote: over.intentQuote ?? 'fix the flaky login test',
    pointers: over.pointers ?? [],
    profileId: over.profileId ?? PROFILE_ID,
    delegation: over.delegation ?? false,
    rationale: over.rationale ?? 'asked',
    targetConversationId: over.targetConversationId,
    templateName: over.templateName,
    designation: over.designation,
    doneWhen: over.doneWhen,
  };
}

function usageStub(claudePct?: number): SuperRouteDeps['usage'] {
  return {
    isInstalled: (t) => t === 'claude-code',
    probeClaude: async () => (claudePct === undefined ? {} : { fiveHourPct: claudePct }),
    probeCodex: async () => ({}),
    probeGrok: async () => ({}),
    probeAgyGroups: async () => [],
    probeKiro: async () => ({}),
  };
}

function deps(usage?: SuperRouteDeps['usage'], extra: Partial<SuperRouteDeps> = {}): SuperRouteDeps {
  return {
    getDb,
    dataDir,
    sessionManager: {
      inFlightSessionForConversation: () => undefined,
      stopSession: vi.fn(async () => ({ stopped: false })),
      reapParkedSessions: vi.fn(async () => 0),
    },
    broadcastAll: () => {},
    catalogue,
    dispatchWorkRequest: dispatch,
    poke,
    deliverNotify: deliver,
    usage,
    ...extra,
  };
}

beforeEach(async () => {
  dispatch = vi.fn(async () => 'dispatched' as const);
  poke = vi.fn();
  deliver = vi.fn(async () => 'delivered' as const);
  dataDir = mkdtempSync(join(tmpdir(), 'tierwyn-super-cards-rt-'));
  const db = openDb(':memory:');
  runMigrations(db, migrations);
  seedDefaultSettings(db);
  seedCatalogue(db);
  enableAllAgents(db);
  setDb(db);
  catalogue.load(db);

  const superAgent = ensureDefaultSuper(db, dataDir);
  superId = superAgent.id;
  updateSuper(db, superId, { enabled: true, profileId: PROFILE_ID });
  const pA = createProject(db, { name: 'Alpha', rootPath: '/tmp/alpha' });
  projectA = pA.id;
  upsertGrant(db, superId, projectA, 'request');
  convA = createConversation(db, { projectId: projectA, title: 'Alpha chat' }).id;
  convSuper = superAgent.conversationId!;
  const sess = createSession(db, {
    id: 'sess-super-cards',
    conversationId: convSuper,
    agentId: 'claude-code',
    agentModelId: PROFILE_ID,
  });
  appendEvent(db, {
    sessionId: sess.id,
    type: 'prompt',
    sender: 'user',
    payload: { text: OPERATOR_TEXT },
  });

  const app = express();
  app.use(express.json());
  registerSuperRoutes(app, deps());
  await new Promise<void>((r) => { server = app.listen(0, '127.0.0.1', () => r()); });
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterEach(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  rmSync(dataDir, { recursive: true, force: true });
});

async function json(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

describe('cookie card review', () => {
  it('Bearer-only approve is 401 when requireAuth is on', async () => {
    const app = express();
    app.use(express.json());
    app.use(requireAuth({
      disabled: false,
      configured: true,
      sessionSecret: 'unit-test-session-secret-value-32bytes',
      passwordHash: 'not-used',
      cookieSecure: false,
    }));
    registerSuperRoutes(app, deps());
    const authed = app.listen(0);
    const port = (authed.address() as { port: number }).port;
    try {
      const tok = issueSpawnToken(convSuper, 's', SUPER_CAPABILITIES);
      const r = await fetch(`http://127.0.0.1:${port}/super/cards/x/approve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
        body: '{}',
      });
      expect(r.status).toBe(401);
    } finally {
      await new Promise<void>((r) => authed.close(() => r()));
    }
  });

  it('approve is 409 quota_floor when cached usage is at the floor, and 200 below', async () => {
    const cardHigh = createCard(getDb(), {
      superId, conversationId: convSuper, origin: 'operator_asked', ttlMs: 86_400_000, drafts: [draft()],
    });
    await new Promise<void>((r) => server.close(() => r()));
    const appHigh = express();
    appHigh.use(express.json());
    registerSuperRoutes(appHigh, deps(usageStub(90)));
    await new Promise<void>((r) => { server = appHigh.listen(0, '127.0.0.1', () => r()); });
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const blocked = await json('POST', `/super/cards/${cardHigh.id}/approve`, { revision: cardHigh.revision });
    expect(blocked.status).toBe(409);
    expect(blocked.body.decision ?? blocked.body.code).toBe('quota_floor');
    expect(getCard(getDb(), cardHigh.id)?.status).toBe('proposed');

    await new Promise<void>((r) => server.close(() => r()));
    const appLow = express();
    appLow.use(express.json());
    registerSuperRoutes(appLow, deps(usageStub(84)));
    await new Promise<void>((r) => { server = appLow.listen(0, '127.0.0.1', () => r()); });
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const ok = await json('POST', `/super/cards/${cardHigh.id}/approve`, { revision: cardHigh.revision });
    expect(ok.status).toBe(200);
    expect(getCard(getDb(), cardHigh.id)?.status).toBe('approved');
  });

  it('cookie approve of a host-only remote profile is 200', async () => {
    const HOST_ONLY_ID = 'codex:gpt-5-host-only';
    const hostOnly: AgentProfile = {
      id: HOST_ONLY_ID,
      agentType: 'codex',
      model: 'gpt-5-host-only',
      label: 'Codex · GPT-5 host-only',
      description: '',
      vision: false,
      steer: true,
      enabled: false,
    };
    const now = Date.now();
    getDb().prepare(
      `INSERT INTO agent_models (id, agent_id, model_name, label, enabled_flag, created_at)
       VALUES (?, 'codex', 'gpt-5-host-only', 'Codex · GPT-5 host-only', 0, ?)`,
    ).run(HOST_ONLY_ID, now);
    catalogue.load(getDb());
    const host = createPendingHost(getDb(), 'box', 'h', now + 60_000);
    updateRemoteHost(getDb(), host.id, { superAccess: true });
    const remote = createProject(getDb(), { name: 'Remote', rootPath: '/tmp/remote-h1', remoteHostId: host.id });
    upsertGrant(getDb(), superId, remote.id, 'request');
    const view: RemoteHostView = {
      id: host.id,
      name: 'box',
      state: 'connected',
      hello: {
        agents: { codex: { installed: true, methods: [], allowed: true } },
        models: {},
      },
      allowMcpSecrets: true,
      allowAgentEnvSecrets: false,
      createdAt: now,
      selection: { agents: ['codex'], profiles: { codex: [HOST_ONLY_ID] } },
    };
    const cat = {
      getProfile: (id: string) => (id === HOST_ONLY_ID ? hostOnly : catalogue.getProfile(id)),
      listAllProfiles: () => [...catalogue.listAllProfiles().filter((p) => p.id !== HOST_ONLY_ID), hostOnly],
    };
    const remoteHostView = (id: string) => (id === host.id ? view : undefined);

    await new Promise<void>((r) => server.close(() => r()));
    const app = express();
    app.use(express.json());
    registerSuperRoutes(app, deps(undefined, { catalogue: cat, remoteHostView }));
    registerSuperAgentRoutes(app, {
      getDb,
      nodeHub: { link: () => { throw new Error('no node'); } },
      remoteHostView,
      sessionManager: {} as SuperAgentRouteDeps['sessionManager'],
      usage: usageStub(),
      catalogue: cat,
    });
    await new Promise<void>((r) => { server = app.listen(0, '127.0.0.1', () => r()); });
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    const tok = issueSpawnToken(convSuper, 'sess-super-cards', SUPER_CAPABILITIES);
    const created = await fetch(`${base}/agent/super/cards`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        origin: 'operator_asked',
        requests: [draft({ projectId: remote.id, profileId: HOST_ONLY_ID })],
      }),
    });
    const createdBody = await created.json() as { cardId?: string; decision?: string };
    expect(created.status).toBe(201);
    expect(createdBody.cardId).toEqual(expect.any(String));

    const approved = await json('POST', `/super/cards/${createdBody.cardId}/approve`, {
      revision: getCard(getDb(), createdBody.cardId!)!.revision,
    });
    expect(approved.status).toBe(200);
    expect(approved.body.decision ?? approved.body.code).not.toBe('profile_not_enabled');
    expect(getCard(getDb(), createdBody.cardId!)?.status).toBe('approved');
  });

  it('approve still succeeds after a later operator prompt (N3)', async () => {
    const card = createCard(getDb(), {
      superId, conversationId: convSuper, origin: 'operator_asked', ttlMs: 86_400_000, drafts: [draft()],
    });
    appendEvent(getDb(), {
      sessionId: 'sess-super-cards',
      type: 'prompt',
      sender: 'user',
      payload: { text: 'thanks' },
    });
    const res = await json('POST', `/super/cards/${card.id}/approve`, { revision: card.revision });
    expect(res.status).toBe(200);
    expect(getCard(getDb(), card.id)?.status).toBe('approved');
    expect(dispatch).toHaveBeenCalled();
  });

  it('approves the only self-proposed card of the day when maxSelfProposedPerDay is 1', async () => {
    updateSuper(getDb(), superId, { settings: { limits: { maxSelfProposedPerDay: 1 } } });
    const card = createCard(getDb(), {
      superId, conversationId: convSuper, origin: 'super_proposed', ttlMs: 86_400_000,
      drafts: [draft({ intentQuote: '' })],
    });
    const res = await json('POST', `/super/cards/${card.id}/approve`, { revision: card.revision });
    expect(res.status).toBe(200);
    expect(getCard(getDb(), card.id)?.status).toBe('approved');
    expect(dispatch).toHaveBeenCalled();
  });

  it('approve after the grant was revoked is 409 not_granted and the card stays proposed', async () => {
    const card = createCard(getDb(), {
      superId, conversationId: convSuper, origin: 'operator_asked', ttlMs: 86_400_000, drafts: [draft()],
    });
    const grant = listGrants(getDb(), superId)[0]!;
    deleteGrant(getDb(), superId, grant.id);
    const res = await json('POST', `/super/cards/${card.id}/approve`, { revision: card.revision });
    expect(res.status).toBe(409);
    expect(res.body.decision ?? res.body.code).toBe('not_granted');
    expect(getCard(getDb(), card.id)?.status).toBe('proposed');
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('an expired card is 409 card_not_pending and status expired', async () => {
    const card = createCard(getDb(), {
      superId, conversationId: convSuper, origin: 'operator_asked', ttlMs: 1, drafts: [draft()],
    });
    getDb().prepare('UPDATE super_cards SET expires_at = ? WHERE id = ?').run(Date.now() - 1000, card.id);
    const res = await json('POST', `/super/cards/${card.id}/approve`, { revision: card.revision });
    expect(res.status).toBe(409);
    expect(res.body.decision ?? res.body.code).toBe('card_not_pending');
    expect(getCard(getDb(), card.id)?.status).toBe('expired');
  });

  it('edit flips new → existing with a valid target; edit on an approved card is 409', async () => {
    const card = createCard(getDb(), {
      superId, conversationId: convSuper, origin: 'operator_asked', ttlMs: 86_400_000, drafts: [draft()],
    });
    const id = card.requests[0]!.id;
    const patched = await json('PATCH', `/super/work-requests/${id}`, {
      revision: card.revision,
      mode: 'existing',
      targetConversationId: convA,
    });
    expect(patched.status).toBe(200);
    expect(patched.body.mode).toBe('existing');
    expect(patched.body.targetConversationId).toBe(convA);
    const decisions = getDb().prepare("SELECT kind FROM super_decisions WHERE kind = 'edited'").all();
    expect(decisions).toHaveLength(1);

    await json('POST', `/super/cards/${card.id}/approve`, { revision: patched.body.revision });
    const again = await json('PATCH', `/super/work-requests/${id}`, { revision: patched.body.revision, goal: 'nope' });
    expect(again.status).toBe(409);
  });

  it('plan routes: reorder, approve, resume and stop, each guarded by revision', async () => {
    const card = createCard(getDb(), {
      superId, conversationId: convSuper, origin: 'operator_asked', ttlMs: 86_400_000, ordered: true,
      drafts: [draft({ doneWhen: 'a' }), draft({ goal: 'second', doneWhen: 'b' })],
    });
    const [first, second] = card.requests.map((r) => r.id);
    const path = `/super/cards/${card.id}`;
    expect((await json('PATCH', path, { revision: -1, sharedNotes: 'x' })).status).toBe(409);
    expect((await json('PATCH', path, { revision: card.revision, sharedNotes: 'a\u200Bb' })).status).toBe(400);
    const patched = await json('PATCH', path, { revision: card.revision, requestIds: [second, first] });
    expect(patched.status).toBe(200);
    expect(patched.body.card.requests.map((r: { id: string }) => r.id)).toEqual([second, first]);

    expect((await json('POST', `${path}/approve`, { revision: card.revision })).status).toBe(409);
    expect((await json('POST', `${path}/approve`, { revision: patched.body.card.revision })).status).toBe(200);
    const revision = () => getCard(getDb(), card.id)!.revision;
    const notPaused = await json('POST', `${path}/resume`, { action: 'continue', revision: revision() });
    expect(notPaused.body.decision).toBe('plan_not_paused');

    getDb().prepare("UPDATE super_cards SET plan_state = 'paused', pause_reason = 'blocked' WHERE id = ?").run(card.id);
    expect((await json('POST', `${path}/resume`, { action: 'continue', revision: -1 })).body.decision).toBe('card_changed');
    expect((await json('POST', `${path}/resume`, { action: 'continue', revision: revision() })).status).toBe(200);
    expect((await json('POST', `${path}/stop`, { revision: -1 })).status).toBe(409);
    expect((await json('POST', `${path}/stop`, { revision: revision() })).status).toBe(200);
    expect(getCard(getDb(), card.id)!.planState).toBe('stopped');
    expect(getRequest(getDb(), first!)!.status).toBe('cancelled');
  });

  it('reject marks all requests rejected', async () => {
    const card = createCard(getDb(), {
      superId, conversationId: convSuper, origin: 'operator_asked', ttlMs: 86_400_000,
      drafts: [draft(), draft({ goal: 'second' })],
    });
    const res = await json('POST', `/super/cards/${card.id}/reject`);
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('rejected');
    expect(getCard(getDb(), card.id)?.requests.every((r) => r.status === 'rejected')).toBe(true);
  });

  it('setSuperEnabled(false) expires all proposed cards', async () => {
    createCard(getDb(), {
      superId, conversationId: convSuper, origin: 'operator_asked', ttlMs: 86_400_000, drafts: [draft()],
    });
    await setSuperEnabled(getDb(), {
      sessionManager: {
        inFlightSessionForConversation: () => undefined,
        stopSession: vi.fn(async () => ({ stopped: false })),
        reapParkedSessions: vi.fn(async () => 0),
      },
      broadcastAll: () => {},
    }, superId, false);
    expect(listCards(getDb(), superId, { status: 'proposed' })).toHaveLength(0);
    expect(listCards(getDb(), superId, { status: 'expired' })).toHaveLength(1);
    expect(listRequests(getDb(), superId).every((r) => r.status === 'expired')).toBe(true);
  });

  it('Needs you counts pending, stuck, and settled-while-disabled', async () => {
    createCard(getDb(), {
      superId, conversationId: convSuper, origin: 'operator_asked', ttlMs: 86_400_000, drafts: [draft({ goal: 'pending' })],
    });
    const stuckCard = createCard(getDb(), {
      superId, conversationId: convSuper, origin: 'operator_asked', ttlMs: 86_400_000, drafts: [draft({ goal: 'stuck' })],
    });
    transitionRequest(getDb(), stuckCard.requests[0]!.id, ['proposed'], 'stuck', { decidedAt: Date.now() });
    const settledCard = createCard(getDb(), {
      superId, conversationId: convSuper, origin: 'operator_asked', ttlMs: 86_400_000, drafts: [draft({ goal: 'stored' })],
    });
    transitionRequest(getDb(), settledCard.requests[0]!.id, ['proposed'], 'settled', { settledAt: Date.now() });

    const items = computeNeedsYou(getDb(), Date.now());
    expect(items.filter((i) => i.kind === 'pending_card').length).toBeGreaterThanOrEqual(1);
    expect(items.filter((i) => i.kind === 'stuck_request')).toHaveLength(1);
    expect(items.filter((i) => i.kind === 'settled_while_disabled')).toHaveLength(1);

    const ack = await json('POST', `/super/work-requests/${settledCard.requests[0]!.id}/ack`, { deliver: false });
    expect(ack.status).toBe(200);
    const after = computeNeedsYou(getDb(), Date.now());
    expect(after.filter((i) => i.kind === 'settled_while_disabled')).toHaveLength(0);
  });
});
