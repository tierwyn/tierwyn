import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import express from 'express';
import type { Server } from 'http';
import { mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { SUPER_SETTINGS_DEFAULTS, type WorkRequestDraft } from '@tierwyn/shared';
import { runMigrations } from '../db/migrate.js';
import { migrations } from '../db/migrations/index.js';
import { seedCatalogue, seedDefaultSettings, enableAllAgents } from '../db/seed.js';
import { catalogue } from '../catalogue.js';
import { createProject } from '../repositories/projects.js';
import { createConversation } from '../repositories/conversations.js';
import { createSession } from '../repositories/sessions.js';
import { appendEvent } from '../repositories/events.js';
import { createPendingHost } from '../repositories/remoteHosts.js';
import {
  createSuper,
  ensureDefaultSuper,
  getSuper,
  listGrants,
  updateSuper,
  upsertGrant,
} from '../repositories/super.js';
import { updateSuperGlobalSettings } from '../repositories/settings.js';
import { validateProposal } from './validate.js';
import { createCard, getCard, getRequest, listCards, transitionRequest } from '../repositories/superRequests.js';
import { issueSpawnToken, peekSpawnToken, SUPER_CAPABILITIES } from '../spawn/tokens.js';
import { registerSuperRoutes } from '../routes/super.js';
import { registerSuperAgentRoutes } from '../routes/superAgent.js';
import { registerProjectMutationRoutes } from '../routes/projects.js';
import { computeNeedsYou } from '../needsYou/compute.js';
import { superWakeAllowed } from './lifecycle.js';
import * as lifecycle from './lifecycle.js';
import { SETTLE_DEBOUNCE_MS, SuperSettlementTracker, deliverSuperNotify, type SuperDeliverDeps } from './settlement.js';
import { dispatchWorkRequest, type SuperDispatchDeps } from './dispatch.js';

const PROFILE_ID = 'claude-code:sonnet-4.6';
const NOW = Date.now();

function draft(over: Partial<WorkRequestDraft> & { projectId: string }): WorkRequestDraft {
  return {
    projectId: over.projectId,
    mode: over.mode ?? 'new',
    targetConversationId: over.targetConversationId,
    goal: over.goal ?? 'fix the flaky login test',
    intentQuote: over.intentQuote ?? 'fix the flaky login test',
    pointers: over.pointers ?? [],
    profileId: over.profileId ?? PROFILE_ID,
    designation: over.designation,
    templateName: over.templateName,
    delegation: over.delegation ?? false,
    rationale: over.rationale ?? 'asked',
  };
}

describe('superWakeAllowed', () => {
  let db: Database.Database;
  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    runMigrations(db, migrations);
  });
  afterEach(() => db.close());

  const base = {
    id: 's',
    name: 'Super',
    projectId: 'p',
    conversationId: null,
    profileId: PROFILE_ID,
    createdAt: 1,
    settings: { ...SUPER_SETTINGS_DEFAULTS },
  };
  it('is true only when enabled and both per-agent and global kill switches are off', () => {
    expect(superWakeAllowed(db, { ...base, enabled: true, settings: { ...SUPER_SETTINGS_DEFAULTS, killSwitch: false } })).toBe(true);
    expect(superWakeAllowed(db, { ...base, enabled: true, settings: { ...SUPER_SETTINGS_DEFAULTS, killSwitch: true } })).toBe(false);
    expect(superWakeAllowed(db, { ...base, enabled: false, settings: { ...SUPER_SETTINGS_DEFAULTS, killSwitch: false } })).toBe(false);
    updateSuperGlobalSettings(db, { killSwitch: true });
    expect(superWakeAllowed(db, { ...base, enabled: true, settings: { ...SUPER_SETTINGS_DEFAULTS, killSwitch: false } })).toBe(false);
  });
});

describe('kill switch and disable end-to-end', () => {
  let db: Database.Database;
  let dataDir: string;
  let superId: string;
  let projectA: string;
  let requestingId: string;
  let superSessId: string;
  let superToken: string;
  let live: Set<string>;
  let prompts: Array<Record<string, unknown>>;
  let dispatchDeps: SuperDispatchDeps;
  let deliverDeps: SuperDeliverDeps;
  let tracker: SuperSettlementTracker;
  let stopSession: ReturnType<typeof vi.fn>;
  let server: Server;
  let base: string;

  beforeEach(async () => {
    vi.spyOn(lifecycle, 'superSandboxReady').mockReturnValue({ ok: true });
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    runMigrations(db, migrations);
    seedDefaultSettings(db);
    seedCatalogue(db);
    enableAllAgents(db);
    catalogue.load(db);
    dataDir = mkdtempSync(join(tmpdir(), 'tierwyn-kill-'));
    const superAgent = ensureDefaultSuper(db, dataDir);
    superId = superAgent.id;
    updateSuper(db, superId, { enabled: true, profileId: PROFILE_ID });
    projectA = createProject(db, { name: 'Alpha', rootPath: '/tmp/a' }).id;
    upsertGrant(db, superId, projectA, 'request');
    requestingId = superAgent.conversationId!;
    superSessId = 'sess-super';
    createSession(db, { id: superSessId, conversationId: requestingId, agentId: 'claude-code', agentModelId: PROFILE_ID });
    appendEvent(db, {
      sessionId: superSessId,
      type: 'prompt',
      sender: 'user',
      payload: { text: 'please fix the flaky login test' },
    });
    superToken = issueSpawnToken(requestingId, superSessId, SUPER_CAPABILITIES);
    live = new Set();
    prompts = [];
    stopSession = vi.fn(async () => ({ stopped: true }));
    dispatchDeps = {
      sessionManager: {
        handlePrompt: vi.fn(async (input) => {
          prompts.push(input as unknown as Record<string, unknown>);
          return 'sess';
        }),
        inFlightSessionForConversation: (id) => (live.has(id) ? { id: `live-${id}` } : undefined) as never,
        hasPendingSteerWork: () => false,
        recordSpawnMarker: vi.fn(),
      },
      catalogue,
      poke: vi.fn(),
      noteActivity: vi.fn(),
    };
    deliverDeps = {
      sessionManager: {
        handlePrompt: dispatchDeps.sessionManager.handlePrompt,
        inFlightSessionForConversation: dispatchDeps.sessionManager.inFlightSessionForConversation,
        messageDescendant: vi.fn(() => 'dropped' as const),
        steerSession: vi.fn(async () => ({ accepted: true } as never)),
        recordSpawnMarker: vi.fn(),
      },
      poke: vi.fn(),
    };
    let clock = NOW;
    tracker = new SuperSettlementTracker({
      getDb: () => db,
      probe: {
        isLive: (id) => live.has(id),
        hasPendingSteerWork: () => false,
      },
      dispatch: dispatchDeps,
      deliver: deliverDeps,
      now: () => (clock += SETTLE_DEBOUNCE_MS + 1),
      debounceMs: 0,
      intervalMs: 60_000,
    });
    // two sightings are needed to settle (interim-message guard)
    const once = tracker.reconcile.bind(tracker);
    tracker.reconcile = async () => { await once(); await once(); };
    const app = express();
    app.use(express.json());
    registerSuperAgentRoutes(app, {
      getDb: () => db,
      nodeHub: { link: () => { throw new Error('no node'); } },
      remoteHostView: () => undefined,
      sessionManager: {} as never,
      usage: {} as never,
      catalogue,
      notify: () => {},
      poke: () => {},
    });
    registerSuperRoutes(app, {
      getDb: () => db,
      dataDir,
      sessionManager: {
        inFlightSessionForConversation: (id) => (id === requestingId ? { id: superSessId } : undefined) as never,
        stopSession: stopSession as never,
        reapParkedSessions: vi.fn(async () => 0),
      },
      broadcastAll: () => {},
      catalogue,
      dispatchWorkRequest: (d, id, now) => dispatchWorkRequest(d, dispatchDeps, id, now),
      deliverNotify: (req, kind) => deliverSuperNotify(db, deliverDeps, req, kind),
    });
    registerProjectMutationRoutes(app, () => db);
    await new Promise<void>((r) => { server = app.listen(0, '127.0.0.1', () => r()); });
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  afterEach(async () => {
    tracker.stop();
    await new Promise<void>((r) => server.close(() => r()));
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('kill switch on → POST /agent/super/cards is 409 kill_switch', async () => {
    const res = await fetch(`${base}/settings/super`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ settings: { killSwitch: true } }),
    });
    expect(res.status).toBe(200);
    expect(stopSession).toHaveBeenCalledWith(superSessId, { initiatedBy: 'system' });
    const stillValid = issueSpawnToken(requestingId, superSessId, SUPER_CAPABILITIES);
    const card = await fetch(`${base}/agent/super/cards`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${stillValid}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ origin: 'operator_asked', requests: [draft({ projectId: projectA })] }),
    });
    expect(card.status).toBe(409);
    expect((await card.json() as { decision: string }).decision).toBe('kill_switch');
  });

  it('queued existing is not dispatched while killed; proceeds after the switch clears', async () => {
    const target = createConversation(db, { projectId: projectA, title: 'existing' });
    const card = createCard(db, {
      superId,
      conversationId: requestingId,
      origin: 'operator_asked',
      ttlMs: 86_400_000,
      drafts: [draft({ projectId: projectA, mode: 'existing', targetConversationId: target.id })],
    });
    const id = card.requests[0]!.id;
    transitionRequest(db, id, ['proposed'], 'open', { decidedAt: NOW });
    live.add(target.id);
    await tracker.reconcile();
    expect(getRequest(db, id)?.dispatchedAt).toBeNull();

    updateSuper(db, superId, { settings: { killSwitch: true } });
    live.delete(target.id);
    await tracker.reconcile();
    expect(getRequest(db, id)?.dispatchedAt).toBeNull();
    expect(prompts).toHaveLength(0);

    updateSuper(db, superId, { settings: { killSwitch: false } });
    await tracker.reconcile();
    expect(getRequest(db, id)?.dispatchedAt).toBeGreaterThanOrEqual(NOW);
    expect(prompts.some((p) => p.conversationId === target.id)).toBe(true);
  });

  it('an already-open root keeps running; notify while killed is stored', async () => {
    const card = createCard(db, {
      superId,
      conversationId: requestingId,
      origin: 'operator_asked',
      ttlMs: 86_400_000,
      drafts: [draft({ projectId: projectA })],
    });
    const id = card.requests[0]!.id;
    const target = createConversation(db, { projectId: projectA, title: 'work' });
    transitionRequest(db, id, ['proposed'], 'open', {
      decidedAt: NOW,
      dispatchedAt: NOW,
      targetConversationId: target.id,
    });
    live.add(target.id);
    updateSuper(db, superId, { settings: { killSwitch: true } });
    await tracker.reconcile();
    expect(getRequest(db, id)?.status).toBe('open');
    expect(live.has(target.id)).toBe(true);

    live.delete(target.id);
    await tracker.reconcile();
    expect(getRequest(db, id)?.status).toBe('settled');
    expect(getRequest(db, id)?.notifiedAt).toBeNull();
    expect(prompts.filter((p) => p.source === 'subagent_notify')).toHaveLength(0);
  });

  it('disable expires pending cards, hides the Super project, revokes the token, keeps grants, stores settle', async () => {
    const pending = createCard(db, {
      superId,
      conversationId: requestingId,
      origin: 'super_proposed',
      ttlMs: 86_400_000,
      drafts: [draft({ projectId: projectA, goal: 'pending card' })],
    });
    const openCard = createCard(db, {
      superId,
      conversationId: requestingId,
      origin: 'operator_asked',
      ttlMs: 86_400_000,
      drafts: [draft({ projectId: projectA, goal: 'already running' })],
    });
    const openId = openCard.requests[0]!.id;
    const target = createConversation(db, { projectId: projectA, title: 'work' });
    createSession(db, { id: 'work-sess', conversationId: target.id, agentId: 'claude-code', agentModelId: PROFILE_ID });
    transitionRequest(db, openId, ['proposed'], 'open', {
      decidedAt: NOW,
      dispatchedAt: NOW,
      targetConversationId: target.id,
    });

    const res = await fetch(`${base}/settings/super`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });
    expect(res.status).toBe(200);
    expect(getCard(db, pending.id)?.status).toBe('expired');
    expect(listCards(db, superId, { status: 'proposed' })).toHaveLength(0);
    expect(peekSpawnToken(superToken)).toBeUndefined();
    expect(listGrants(db, superId)).toHaveLength(1);

    const projects = await fetch(`${base}/projects`);
    const ids = ((await projects.json()) as { projects: { id: string }[] }).projects.map((p) => p.id);
    expect(ids).not.toContain(getSuper(db, superId)!.projectId);

    await tracker.reconcile();
    expect(getRequest(db, openId)?.status).toBe('settled');
    expect(getRequest(db, openId)?.notifiedAt).toBeNull();
    // Coordinator kinds appear once the Coordinator is re-enabled.
    expect(computeNeedsYou(db, NOW).filter((i) => i.kind === 'settled_while_disabled')).toHaveLength(0);
    updateSuper(db, superId, { enabled: true });
    const needs = computeNeedsYou(db, NOW);
    expect(needs.filter((i) => i.kind === 'settled_while_disabled')).toHaveLength(1);
  });

  it('re-enable with a host opt-in now off lists it in droppedGrants', async () => {
    const host = createPendingHost(db, 'box', 'tok', Date.now() + 60_000);
    const remote = createProject(db, { name: 'Remote', rootPath: '/r', remoteHostId: host.id });
    const remoteGrant = upsertGrant(db, superId, remote.id, 'observe');
    await fetch(`${base}/settings/super`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });
    const en = await fetch(`${base}/settings/super`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ profileId: PROFILE_ID, enabled: true }),
    });
    expect(en.status).toBe(200);
    const body = await en.json() as { droppedGrants: { id: string }[] };
    expect(body.droppedGrants.map((g) => g.id)).toEqual([remoteGrant.id]);
  });

  it('global kill switch blocks both Supers while per-agent kill switch only affects that Super', async () => {
    const superB = createSuper(db, dataDir, { name: 'Beta', profileId: PROFILE_ID });
    updateSuper(db, superB.id, { enabled: true });
    upsertGrant(db, superB.id, projectA, 'request');
    const sessB = createSession(db, {
      id: 'sess-b',
      conversationId: superB.conversationId!,
      agentId: 'claude-code',
      agentModelId: PROFILE_ID,
    });
    appendEvent(db, { sessionId: sessB.id, type: 'prompt', sender: 'user', payload: { type: 'prompt', text: 'fix the flaky login test' }, ts: NOW });
    const reqB = createCard(db, {
      superId: superB.id,
      conversationId: superB.conversationId!,
      origin: 'operator_asked',
      ttlMs: 60_000,
      now: NOW,
      drafts: [draft({ projectId: projectA })],
    });
    const reqBId = reqB.requests[0]!.id;
    transitionRequest(db, reqBId, ['proposed'], 'open', { decidedAt: NOW, dispatchedAt: NOW });

    const reqA = createCard(db, {
      superId,
      conversationId: requestingId,
      origin: 'operator_asked',
      ttlMs: 60_000,
      now: NOW,
      drafts: [draft({ projectId: projectA })],
    });
    const reqAId = reqA.requests[0]!.id;
    transitionRequest(db, reqAId, ['proposed'], 'open', { decidedAt: NOW, dispatchedAt: NOW });

    // Per-agent kill switch on A leaves B unaffected
    updateSuper(db, superId, { settings: { ...getSuper(db, superId)!.settings, killSwitch: true } });
    expect(validateProposal(db, getSuper(db, superId)!, {
      conversationId: requestingId,
      origin: 'operator_asked',
      drafts: [draft({ projectId: projectA })],
    }, { quotaPct: () => undefined, now: () => NOW, catalogue })?.code).toBe('kill_switch');
    expect(validateProposal(db, getSuper(db, superB.id)!, {
      conversationId: superB.conversationId!,
      origin: 'operator_asked',
      drafts: [draft({ projectId: projectA })],
    }, { quotaPct: () => undefined, now: () => NOW, catalogue })).toBeNull();

    // Clear per-agent switch, turn ON global switch via REST
    updateSuper(db, superId, { settings: { ...getSuper(db, superId)!.settings, killSwitch: false } });
    const pendingB = createCard(db, {
      superId: superB.id,
      conversationId: superB.conversationId!,
      origin: 'operator_asked',
      ttlMs: 60_000,
      now: NOW,
      drafts: [draft({ projectId: projectA })],
    });
    const res = await fetch(`${base}/settings/super/global`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ killSwitch: true }),
    });
    expect(res.status).toBe(200);
    // Pending card on B expired by global switch
    expect(getCard(db, pendingB.id)?.status).toBe('expired');

    // Both Supers fail validateProposal with kill_switch and deliverSuperNotify returns 'stored'
    for (const [sid, cid, rid] of [[superId, requestingId, reqAId], [superB.id, superB.conversationId!, reqBId]] as const) {
      expect(validateProposal(db, getSuper(db, sid)!, {
        conversationId: cid,
        origin: 'operator_asked',
        drafts: [draft({ projectId: projectA })],
      }, { quotaPct: () => undefined, now: () => NOW, catalogue })?.code).toBe('kill_switch');
      const outcome = await deliverSuperNotify(db, deliverDeps, getRequest(db, rid)!, 'settled');
      expect(outcome).toBe('stored');
    }
  });
});
