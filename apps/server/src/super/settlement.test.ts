import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import express from 'express';
import type { Server } from 'http';
import { mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { runMigrations } from '../db/migrate.js';
import { migrations } from '../db/migrations/index.js';
import { seedCatalogue, seedDefaultSettings, enableAllAgents } from '../db/seed.js';
import { catalogue } from '../catalogue.js';
import { createProject } from '../repositories/projects.js';
import { createConversation, getConversation } from '../repositories/conversations.js';
import { createSession } from '../repositories/sessions.js';
import { appendEvent } from '../repositories/events.js';
import { createSuper, ensureDefaultSuper, updateSuper, upsertGrant } from '../repositories/super.js';
import { createCard, getRequest, transitionRequest } from '../repositories/superRequests.js';
import { createSpawnEdge } from '../repositories/spawnEdges.js';
import { createTimer } from '../repositories/conversationTimers.js';
import { createSpawnRequest } from '../repositories/spawnRequests.js';
import { registerSuperRoutes } from '../routes/super.js';
import type { SpawnMarker, WorkRequestDraft } from '@tierwyn/shared';
import {
  SETTLE_DEBOUNCE_MS,
  SPAWN_GRACE_MS,
  SuperSettlementTracker,
  deliverSuperNotify,
  isSettled,
  superStepIn,
  type SettleProbe,
  type SuperDeliverDeps,
} from './settlement.js';
import type { SuperDispatchDeps } from './dispatch.js';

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

describe('settlement tracker', () => {
  let db: Database.Database;
  let dataDir: string;
  let superId: string;
  let projectA: string;
  let requestingId: string;
  let live: Set<string>;
  let pendingSteer: Set<string>;
  let prompts: Array<Record<string, unknown>>;
  let steers: Array<{ sessionId: string; text: string }>;
  let markers: Array<{ conversationId: string; marker: SpawnMarker }>;
  let probe: SettleProbe;
  let dispatchDeps: SuperDispatchDeps;
  let deliverDeps: SuperDeliverDeps;
  let tracker: SuperSettlementTracker;

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    runMigrations(db, migrations);
    seedDefaultSettings(db);
    seedCatalogue(db);
    enableAllAgents(db);
    catalogue.load(db);
    dataDir = mkdtempSync(join(tmpdir(), 'tierwyn-settle-'));
    const superAgent = ensureDefaultSuper(db, dataDir);
    superId = superAgent.id;
    updateSuper(db, superId, { enabled: true, profileId: PROFILE_ID });
    projectA = createProject(db, { name: 'Alpha', rootPath: '/tmp/a' }).id;
    upsertGrant(db, superId, projectA, 'request');
    requestingId = createConversation(db, { projectId: superAgent.projectId, title: 'Super chat' }).id;
    createSession(db, { id: 'super-sess', conversationId: requestingId, agentId: 'claude-code', agentModelId: PROFILE_ID });
    live = new Set();
    pendingSteer = new Set();
    prompts = [];
    steers = [];
    markers = [];
    probe = {
      isLive: (id) => live.has(id),
      hasPendingSteerWork: (id) => pendingSteer.has(id),
    };
    dispatchDeps = {
      sessionManager: {
        handlePrompt: vi.fn(async (input) => {
          prompts.push(input as unknown as Record<string, unknown>);
          return 'sess';
        }),
        inFlightSessionForConversation: (id) => (live.has(id) ? { id: `live-${id}` } : undefined) as never,
        hasPendingSteerWork: (id) => pendingSteer.has(id),
        recordSpawnMarker: (conversationId, marker) => { markers.push({ conversationId, marker }); },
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
        steerSession: vi.fn(async (sessionId, text) => {
          steers.push({ sessionId, text });
          return { accepted: true } as never;
        }),
        recordSpawnMarker: (conversationId, marker) => { markers.push({ conversationId, marker }); },
      },
      poke: vi.fn(),
    };
    let clock = NOW;
    tracker = new SuperSettlementTracker({
      getDb: () => db,
      probe,
      dispatch: dispatchDeps,
      deliver: deliverDeps,
      now: () => (clock += SETTLE_DEBOUNCE_MS + 1),
      debounceMs: 0,
      intervalMs: 60_000,
    });
    // two sightings are needed to settle (interim-message guard)
    const once = tracker.reconcile.bind(tracker);
    tracker.reconcile = async () => { await once(); await once(); };
  });

  afterEach(() => {
    tracker.stop();
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  function openDispatched(over: Partial<WorkRequestDraft> = {}) {
    const card = createCard(db, {
      superId,
      conversationId: requestingId,
      origin: 'operator_asked',
      ttlMs: 86_400_000,
      drafts: [draft({ projectId: projectA, ...over })],
    });
    const id = card.requests[0]!.id;
    const target = over.mode === 'existing' && over.targetConversationId
      ? getConversation(db, over.targetConversationId)!
      : createConversation(db, { projectId: projectA, title: 'work' });
    transitionRequest(db, id, ['proposed'], 'open', {
      decidedAt: NOW,
      dispatchedAt: NOW,
      targetConversationId: target.id,
    });
    const sessId = `work-${target.id}`;
    createSession(db, { id: sessId, conversationId: target.id, agentId: 'claude-code', agentModelId: PROFILE_ID });
    appendEvent(db, {
      sessionId: sessId,
      type: 'message',
      sender: 'agent',
      payload: { chunk: 'the login test is green now', final: true },
    });
    return { id, target };
  }

  it('exports the 5s debounce and 120s spawn grace', () => {
    expect(SETTLE_DEBOUNCE_MS).toBe(5_000);
    expect(SPAWN_GRACE_MS).toBe(120_000);
  });

  it('(a) idle root with no descendants settles once; a second reconcile sends nothing', async () => {
    const { id } = openDispatched();
    await tracker.reconcile();
    expect(getRequest(db, id)?.status).toBe('settled');
    expect(prompts.filter((p) => p.source === 'subagent_notify')).toHaveLength(1);
    const text = String(prompts[0]!.text);
    expect(text).toContain(`Work request ${id} settled in Alpha`);
    expect(text).toContain('operatorSteppedIn=false');
    await tracker.reconcile();
    expect(prompts.filter((p) => p.source === 'subagent_notify')).toHaveLength(1);
  });

  it('(b) a child created after decided_at that is live blocks settle; idle then settles', async () => {
    const { id, target } = openDispatched();
    const child = createConversation(db, {
      projectId: projectA,
      title: 'child',
      parentConversationId: target.id,
    });
    live.add(child.id);
    expect(isSettled(db, getRequest(db, id)!, probe, NOW)).toBe(false);
    await tracker.reconcile();
    expect(getRequest(db, id)?.status).toBe('open');
    live.delete(child.id);
    await tracker.reconcile();
    expect(getRequest(db, id)?.status).toBe('settled');
  });

  it('(c) an open edge 10s old with the child idle is not settled; at 130s it is (RF4)', async () => {
    const { id, target } = openDispatched();
    const child = createConversation(db, {
      projectId: projectA,
      title: 'spawn-child',
      parentConversationId: target.id,
    });
    createSpawnEdge(db, {
      parentConversationId: target.id,
      childConversationId: child.id,
      notifyParent: false,
    });
    db.prepare('UPDATE spawn_edges SET created_at = ? WHERE child_conversation_id = ?')
      .run(NOW - 10_000, child.id);
    expect(isSettled(db, getRequest(db, id)!, probe, NOW)).toBe(false);
    db.prepare('UPDATE spawn_edges SET created_at = ? WHERE child_conversation_id = ?')
      .run(NOW - 130_000, child.id);
    expect(isSettled(db, getRequest(db, id)!, probe, NOW)).toBe(true);
  });

  it('(d) a pending timer on the root blocks settle', async () => {
    const { id, target } = openDispatched();
    createTimer(db, {
      conversationId: target.id,
      prompt: 'ping',
      profileId: PROFILE_ID,
      fireAtMs: NOW + 60_000,
    });
    expect(isSettled(db, getRequest(db, id)!, probe, NOW)).toBe(false);
  });

  it('(e) superStepIn on a child marks operatorSteppedIn and the notify header says so', async () => {
    const { id, target } = openDispatched();
    const child = createConversation(db, {
      projectId: projectA,
      title: 'child',
      parentConversationId: target.id,
    });
    expect(superStepIn(db, child.id)).toContain(id);
    expect(getRequest(db, id)?.operatorSteppedIn).toBe(true);
    await tracker.reconcile();
    const text = String(prompts.find((p) => p.source === 'subagent_notify')!.text);
    expect(text).toContain('operatorSteppedIn=true');
  });

  it('(f) past the 6h timeout → one stuck delivery, later settled → one settled delivery', async () => {
    const { id, target } = openDispatched();
    db.prepare('UPDATE super_work_requests SET decided_at = ? WHERE id = ?').run(NOW - 7 * 3_600_000, id);
    live.add(target.id);
    await tracker.reconcile();
    expect(getRequest(db, id)?.status).toBe('stuck');
    expect(prompts.filter((p) => String(p.text).includes(`Work request ${id} stuck`))).toHaveLength(1);
    live.delete(target.id);
    await tracker.reconcile();
    expect(getRequest(db, id)?.status).toBe('settled');
    expect(prompts.filter((p) => String(p.text).includes(`Work request ${id} settled`))).toHaveLength(1);
  });

  it('(g) Super disabled at settle stores with notified_at null; ack deliver:true then delivers', async () => {
    const { id } = openDispatched();
    updateSuper(db, superId, { enabled: false });
    await tracker.reconcile();
    expect(getRequest(db, id)?.status).toBe('settled');
    expect(getRequest(db, id)?.notifiedAt).toBeNull();
    expect(prompts).toHaveLength(0);

    updateSuper(db, superId, { enabled: true, profileId: PROFILE_ID });
    const app = express();
    app.use(express.json());
    registerSuperRoutes(app, {
      getDb: () => db,
      dataDir,
      sessionManager: {
        inFlightSessionForConversation: () => undefined,
        stopSession: vi.fn(async () => ({ stopped: false })),
        reapParkedSessions: vi.fn(async () => 0),
      },
      broadcastAll: () => {},
      deliverNotify: (req, kind) => deliverSuperNotify(db, deliverDeps, req, kind),
    });
    const server: Server = await new Promise((r) => {
      const s = app.listen(0, '127.0.0.1', () => r(s));
    });
    try {
      const port = (server.address() as { port: number }).port;
      const res = await fetch(`http://127.0.0.1:${port}/super/work-requests/${id}/ack`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deliver: true }),
      });
      expect(res.status).toBe(200);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
    expect(prompts.filter((p) => p.source === 'subagent_notify')).toHaveLength(1);
    expect(getRequest(db, id)?.notifiedAt).not.toBeNull();
  });

  it('(h) start() on an open dispatched idle request settles it immediately (RF5)', async () => {
    const { id } = openDispatched();
    tracker.start();
    await vi.waitFor(() => expect(getRequest(db, id)?.status).toBe('settled'));
  });

  it('(i) a queued existing request dispatches when noteActivity(target) fires after idle', async () => {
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
    live.delete(target.id);
    tracker.noteActivity(target.id);
    await vi.waitFor(() => expect(getRequest(db, id)?.dispatchedAt).toBeGreaterThanOrEqual(NOW));
    expect(prompts.some((p) => p.conversationId === target.id && p.superRequest)).toBe(true);
  });

  it('(j) stuck timeout 0 never marks stuck', async () => {
    updateSuper(db, superId, {
      enabled: true,
      profileId: PROFILE_ID,
      settings: { stuckTimeoutHours: 0 },
    });
    const { id, target } = openDispatched();
    db.prepare('UPDATE super_work_requests SET decided_at = ? WHERE id = ?').run(NOW - 24 * 3_600_000, id);
    live.add(target.id);
    await tracker.reconcile();
    expect(getRequest(db, id)?.status).toBe('open');
  });

  it('missing last session on the Super chat does not stamp notified_at', async () => {
    const { id } = openDispatched();
    db.prepare('DELETE FROM sessions WHERE conversation_id = ?').run(requestingId);
    await tracker.reconcile();
    expect(getRequest(db, id)?.status).toBe('settled');
    expect(getRequest(db, id)?.notifiedAt).toBeNull();
    expect(prompts).toHaveLength(0);
  });

  it('a notify throw rolls back notified_at and still notifies later requests', async () => {
    const a = openDispatched({ goal: 'first' });
    const b = openDispatched({ goal: 'second' });
    let calls = 0;
    deliverDeps.sessionManager.handlePrompt = vi.fn(async (input) => {
      calls += 1;
      if (calls === 1) throw new Error('boom');
      prompts.push(input as unknown as Record<string, unknown>);
      return 'sess';
    });
    await tracker.reconcile();
    expect(getRequest(db, a.id)?.status).toBe('settled');
    expect(getRequest(db, b.id)?.status).toBe('settled');
    expect(getRequest(db, a.id)?.notifiedAt).toBeNull();
    expect(getRequest(db, b.id)?.notifiedAt).not.toBeNull();
    expect(prompts.filter((p) => p.source === 'subagent_notify')).toHaveLength(1);
  });

  it('a pending spawn request on the root blocks settle', async () => {
    const { id, target } = openDispatched();
    createSpawnRequest(db, {
      parentConversationId: target.id,
      parentSessionId: 'work-sess',
      prompt: 'spawn a helper',
      wait: false,
      notifyParent: false,
    });
    expect(isSettled(db, getRequest(db, id)!, probe, NOW)).toBe(false);
  });

  it('settle records one result marker on the Super chat; a second reconcile does not', async () => {
    const { id, target } = openDispatched();
    await tracker.reconcile();
    expect(getRequest(db, id)?.status).toBe('settled');
    const settleMarks = markers.filter((m) => m.marker.kind === 'result');
    expect(settleMarks).toHaveLength(1);
    expect(settleMarks[0]!.conversationId).toBe(requestingId);
    expect(settleMarks[0]!.marker.childConversationId).toBe(target.id);
    expect(settleMarks[0]!.marker.role).toBe('work request');
    expect(settleMarks[0]!.marker.text).toMatch(/^◀ work request settled:/);
    const countAfterFirst = markers.length;
    await tracker.reconcile();
    expect(markers.filter((m) => m.marker.kind === 'result')).toHaveLength(1);
    expect(markers).toHaveLength(countAfterFirst);
  });

  it('settle records a result marker even when killSwitch blocks the wake', async () => {
    const { id, target } = openDispatched();
    updateSuper(db, superId, { settings: { killSwitch: true } });
    await tracker.reconcile();
    expect(getRequest(db, id)?.status).toBe('settled');
    expect(getRequest(db, id)?.notifiedAt).toBeNull();
    expect(prompts).toHaveLength(0);
    expect(markers).toEqual([
      expect.objectContaining({
        conversationId: requestingId,
        marker: expect.objectContaining({
          kind: 'result',
          childConversationId: target.id,
        }),
      }),
    ]);
  });

  it('stuck transition records one stalled marker', async () => {
    const { id, target } = openDispatched();
    db.prepare('UPDATE super_work_requests SET decided_at = ? WHERE id = ?').run(NOW - 7 * 3_600_000, id);
    live.add(target.id);
    await tracker.reconcile();
    expect(getRequest(db, id)?.status).toBe('stuck');
    const stalled = markers.filter((m) => m.marker.kind === 'stalled');
    expect(stalled).toHaveLength(1);
    expect(stalled[0]!.conversationId).toBe(requestingId);
    expect(stalled[0]!.marker.text).toMatch(/^⚠ work request stuck:/);
    await tracker.reconcile();
    expect(markers.filter((m) => m.marker.kind === 'stalled')).toHaveLength(1);
  });

  it('reconciles two enabled Supers independently', async () => {
    const { id: idA } = openDispatched();
    const superB = createSuper(db, dataDir, { name: 'Beta', profileId: PROFILE_ID });
    updateSuper(db, superB.id, { enabled: true });
    upsertGrant(db, superB.id, projectA, 'request');
    const sessB = createSession(db, {
      id: 'sess-sb',
      conversationId: superB.conversationId!,
      agentId: 'claude-code',
      agentModelId: PROFILE_ID,
    });
    appendEvent(db, { sessionId: sessB.id, type: 'prompt', sender: 'user', payload: { type: 'prompt', text: 'do b' }, ts: NOW });
    const targetB = createConversation(db, { projectId: projectA, title: 'target-b' });
    const cardB = createCard(db, {
      superId: superB.id,
      conversationId: superB.conversationId!,
      origin: 'operator_asked',
      ttlMs: 60_000,
      now: NOW,
      drafts: [draft({ projectId: projectA, goal: 'task B' })],
    });
    const idB = cardB.requests[0]!.id;
    transitionRequest(db, idB, ['proposed'], 'open', {
      decidedAt: NOW,
      dispatchedAt: NOW,
      targetConversationId: targetB.id,
    });

    await tracker.reconcile();
    expect(getRequest(db, idA)?.status).toBe('settled');
    expect(getRequest(db, idA)?.notifiedAt).not.toBeNull();
    expect(getRequest(db, idB)?.status).toBe('settled');
    expect(getRequest(db, idB)?.notifiedAt).not.toBeNull();
    expect(prompts.some((p) => p.conversationId === requestingId)).toBe(true);
    expect(prompts.some((p) => p.conversationId === superB.conversationId)).toBe(true);
  });
});
