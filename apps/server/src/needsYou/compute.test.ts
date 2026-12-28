import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import Database from 'better-sqlite3';
import { runMigrations } from '../db/migrate.js';
import { migrations } from '../db/migrations/index.js';
import { seedDefaultSettings } from '../db/seed.js';
import { createProject } from '../repositories/projects.js';
import { createConversation } from '../repositories/conversations.js';
import { createSession } from '../repositories/sessions.js';
import { appendEvent } from '../repositories/events.js';
import { createSuper, ensureDefaultSuper, upsertGrant } from '../repositories/super.js';
import { createSpawnEdge, resolveSpawnEdge } from '../repositories/spawnEdges.js';
import { createGlobalTask } from '../repositories/globalTasks.js';
import { insertHandoff } from '../repositories/handoffs.js';
import { createTimer, setTimerError, SUPERSEDED_TIMER_ERROR } from '../repositories/conversationTimers.js';
import { setExtraRedactor } from '../secrets/redactAll.js';
import { createSpawnRequest, SPAWN_REQUEST_TTL_MS } from '../repositories/spawnRequests.js';
import { updateGlobalTasksSettings } from '../repositories/settings.js';
import {
  computeNeedsYou,
  dismissNeedsYouItem,
  needsYouForSuper,
  NEEDS_YOU_ORDER,
  type NeedsYouProbe,
} from './compute.js';

const NOW = 1_800_000_000_000;
const PROFILE_ID = 'claude-code:test-model';

let db: Database.Database;
let dataDir: string;
let projectA: string;
let projectB: string;
let convA: string;
let convB: string;
let sessA: string;
let sessB: string;

function makeProbe(opts?: {
  inFlight?: { sessionId: string; conversationId: string; lastStatus?: 'running' | 'waiting' | 'thinking' }[];
  usagePending?: string[];
}): NeedsYouProbe {
  const pending = new Set(opts?.usagePending ?? []);
  return {
    inFlight: () => opts?.inFlight ?? [],
    usagePending: (cid) => pending.has(cid),
  };
}

function enableGlobalTasks(staleAfterHours = 24): void {
  updateGlobalTasksSettings(db, { enabled: true, staleAfterHours });
}

function touchConv(convId: string, updatedAt: number): void {
  db.prepare(`UPDATE conversations SET updated_at = ? WHERE id = ?`).run(updatedAt, convId);
}

beforeEach(() => {
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db, migrations);
  seedDefaultSettings(db);
  dataDir = mkdtempSync(join(tmpdir(), 'tierwyn-needsyou-'));

  db.prepare(`INSERT INTO agents (id, type, label, created_at) VALUES ('claude-code', 'claude-code', 'Claude Code', ?)`).run(NOW);
  db.prepare(
    `INSERT INTO agent_models (id, agent_id, model_name, label, enabled_flag, created_at)
     VALUES (?, 'claude-code', 'test-model', 'Test', 1, ?)`,
  ).run(PROFILE_ID, NOW);

  const pA = createProject(db, { name: 'Alpha', rootPath: '/tmp/ny-a' });
  const pB = createProject(db, { name: 'Beta', rootPath: '/tmp/ny-b' });
  projectA = pA.id;
  projectB = pB.id;
  convA = createConversation(db, { projectId: pA.id, title: 'Alpha chat' }).id;
  convB = createConversation(db, { projectId: pB.id, title: 'Beta chat' }).id;
  sessA = createSession(db, { id: 'sess-a', conversationId: convA, agentId: 'claude-code', agentModelId: PROFILE_ID }).id;
  sessB = createSession(db, { id: 'sess-b', conversationId: convB, agentId: 'claude-code', agentModelId: PROFILE_ID }).id;
  touchConv(convA, NOW);
  touchConv(convB, NOW);
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

describe('computeNeedsYou — deduplication and scoping', () => {
  it('a project granted to two Coordinators yields one stale task, one waiting item and one errored child', () => {
    enableGlobalTasks(24);
    const s1 = ensureDefaultSuper(db, dataDir);
    const s2 = createSuper(db, dataDir, { name: 'Second', profileId: null });
    upsertGrant(db, s1.id, projectA, 'observe');
    upsertGrant(db, s2.id, projectA, 'observe');

    appendEvent(db, {
      sessionId: sessA, type: 'interaction_request',
      payload: { requestId: 'req-1', kind: 'permission', prompt: 'Allow?', choices: [] },
      sender: 'agent', ts: NOW, seq: 1,
    });
    const child = createConversation(db, { projectId: projectA, title: 'Child' });
    const edge = createSpawnEdge(db, {
      parentConversationId: convB, childConversationId: child.id, notifyParent: true,
    });
    resolveSpawnEdge(db, edge.id, 'resolved', 'failed');
    db.prepare(`UPDATE spawn_edges SET resolved_at = ? WHERE id = ?`).run(NOW, edge.id);

    createGlobalTask(db, {
      projectId: projectA, conversationId: convA, sessionId: sessA,
      conversationTitle: 'Alpha chat', title: 'Stale task', description: '', testing: '', progress: '',
      now: NOW - 50 * 3_600_000,
    });

    const items = computeNeedsYou(db, NOW, makeProbe({
      inFlight: [{ sessionId: sessA, conversationId: convA, lastStatus: 'waiting' }],
    }));
    expect(items.filter((i) => i.kind === 'waiting_interaction')).toHaveLength(1);
    expect(items.filter((i) => i.kind === 'errored_child')).toHaveLength(1);
    expect(items.filter((i) => i.kind === 'stale_task')).toHaveLength(1);
    // Granted-project items do NOT carry superId, so Coordinator sidebar pill counts 0.
    expect(needsYouForSuper(items, s1.id)).toBe(0);
    expect(needsYouForSuper(items, s2.id)).toBe(0);
  });

  it('waiting items appear for regular project, Assistant, and Coordinator inbox with no Coordinator enabled; Coordinator inbox carries superId', () => {
    const assistantProj = createProject(db, { name: 'My Assistant', rootPath: '/tmp/ny-asst', kind: 'isolated' });
    const asstConv = createConversation(db, { projectId: assistantProj.id, title: 'Assistant chat' });
    const asstSess = createSession(db, { id: 'sess-asst', conversationId: asstConv.id, agentId: 'claude-code', agentModelId: PROFILE_ID }).id;

    const sup = ensureDefaultSuper(db, dataDir);
    db.prepare(`UPDATE super_agents SET enabled = 0 WHERE id = ?`).run(sup.id);
    const supConv = createConversation(db, { projectId: sup.projectId!, title: 'Coord inbox' });
    const supSess = createSession(db, { id: 'sess-sup', conversationId: supConv.id, agentId: 'claude-code', agentModelId: PROFILE_ID }).id;

    for (const [sid, rid] of [[sessA, 'r-reg'], [asstSess, 'r-asst'], [supSess, 'r-sup']] as const) {
      appendEvent(db, {
        sessionId: sid, type: 'interaction_request',
        payload: { requestId: rid, kind: 'question', prompt: `Q ${rid}`, choices: [] },
        sender: 'agent', ts: NOW, seq: 1,
      });
    }

    const items = computeNeedsYou(db, NOW, makeProbe({
      inFlight: [
        { sessionId: sessA, conversationId: convA, lastStatus: 'waiting' },
        { sessionId: asstSess, conversationId: asstConv.id, lastStatus: 'waiting' },
        { sessionId: supSess, conversationId: supConv.id, lastStatus: 'waiting' },
      ],
    }));

    const reg = items.find((i) => i.refId === 'r-reg');
    const asst = items.find((i) => i.refId === 'r-asst');
    const coord = items.find((i) => i.refId === 'r-sup');
    expect(reg).toMatchObject({ projectId: projectA, projectName: 'Alpha', superId: null });
    expect(asst).toMatchObject({ projectId: assistantProj.id, projectName: 'My Assistant', superId: null });
    expect(coord).toMatchObject({ projectId: sup.projectId, superId: sup.id, superName: sup.name });
  });
});

describe('computeNeedsYou — waiting_interaction', () => {
  it('resolved, parked and aborted sessions yield nothing; waiting without a request yields generic item', () => {
    appendEvent(db, {
      sessionId: sessA, type: 'interaction_request',
      payload: { requestId: 'r1', kind: 'permission', prompt: 'ok?', choices: [] },
      sender: 'agent', ts: NOW - 10, seq: 1,
    });
    appendEvent(db, {
      sessionId: sessA, type: 'interaction_resolved',
      payload: { requestId: 'r1', selection: ['allow'], resolution: 'answered' },
      sender: 'user', ts: NOW - 5, seq: 2,
    });
    // sessB has no interaction_request, only status=waiting
    appendEvent(db, {
      sessionId: sessB, type: 'status',
      payload: { status: 'waiting' },
      sender: 'agent', ts: NOW - 3, seq: 1,
    });

    // When neither is inFlight (parked/aborted), nothing shows.
    expect(computeNeedsYou(db, NOW, makeProbe())).toEqual([]);

    // When sessA is running (resolved) and sessB is waiting (no request), only generic item for sessB shows.
    const items = computeNeedsYou(db, NOW, makeProbe({
      inFlight: [
        { sessionId: sessA, conversationId: convA, lastStatus: 'running' },
        { sessionId: sessB, conversationId: convB, lastStatus: 'waiting' },
      ],
    }));
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      kind: 'waiting_interaction',
      refId: sessB,
      conversationId: convB,
      action: 'Open chat',
      detail: null,
      since: NOW - 3,
    });
  });
});

describe('computeNeedsYou — errored_session', () => {
  it('shows after status:error and hides on newer prompt, steer, done, view, archive, /btw, in-flight, usagePending, or auto-resume timer; operator timer does not hide; mark unread brings back', () => {
    appendEvent(db, {
      sessionId: sessA, type: 'error',
      payload: { message: 'boom from error event' },
      sender: 'agent', ts: NOW - 20, seq: 1,
    });
    appendEvent(db, {
      sessionId: sessA, type: 'status',
      payload: { status: 'error' },
      sender: 'agent', ts: NOW - 10, seq: 2,
    });

    // Base case: shown with error event message
    let items = computeNeedsYou(db, NOW, makeProbe());
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      kind: 'errored_session',
      refId: convA,
      detail: 'boom from error event',
      since: NOW - 10,
    });

    // Hidden while in flight
    expect(computeNeedsYou(db, NOW, makeProbe({
      inFlight: [{ sessionId: sessA, conversationId: convA, lastStatus: 'running' }],
    }))).toEqual([]);

    // Hidden while usage watcher is pending
    expect(computeNeedsYou(db, NOW, makeProbe({ usagePending: [convA] }))).toEqual([]);

    // Pending operator timer does NOT hide it
    const opTimer = createTimer(db, {
      conversationId: convA, prompt: 'later', profileId: PROFILE_ID,
      fireAtMs: NOW + 60_000, origin: 'operator',
    });
    expect(computeNeedsYou(db, NOW, makeProbe())).toHaveLength(1);

    // Pending auto-resume timer DOES hide it
    const autoTimer = createTimer(db, {
      conversationId: convA, prompt: 'resume', profileId: PROFILE_ID,
      fireAtMs: NOW + 60_000, origin: 'auto-resume',
    });
    expect(computeNeedsYou(db, NOW, makeProbe())).toEqual([]);
    db.prepare(`UPDATE conversation_timers SET cancelled_at = ? WHERE id IN (?, ?)`).run(NOW, opTimer.id, autoTimer.id);

    // Viewing hides it; mark unread (last_viewed_at = 0) brings it back
    db.prepare(`UPDATE conversations SET last_viewed_at = ? WHERE id = ?`).run(NOW, convA);
    expect(computeNeedsYou(db, NOW, makeProbe())).toEqual([]);
    db.prepare(`UPDATE conversations SET last_viewed_at = 0 WHERE id = ?`).run(convA);
    expect(computeNeedsYou(db, NOW, makeProbe())).toHaveLength(1);

    // Archived hides it
    db.prepare(`UPDATE conversations SET archived = 1 WHERE id = ?`).run(convA);
    expect(computeNeedsYou(db, NOW, makeProbe())).toEqual([]);
    db.prepare(`UPDATE conversations SET archived = 0 WHERE id = ?`).run(convA);

    // /btw child hides it
    db.prepare(
      `INSERT INTO btw_queries (id, parent_conv_id, child_conv_id, question, status, agent_id, created_at)
       VALUES ('btw-1', ?, ?, 'q', 'done', 'claude-code', ?)`,
    ).run(convB, convA, NOW);
    expect(computeNeedsYou(db, NOW, makeProbe())).toEqual([]);
    db.prepare(`DELETE FROM btw_queries WHERE id = 'btw-1'`).run();

    // Newer steer hides it
    const steerEv = appendEvent(db, {
      sessionId: sessA, type: 'steer', payload: { text: 'retry' }, sender: 'user', ts: NOW - 5, seq: 3,
    });
    expect(computeNeedsYou(db, NOW, makeProbe())).toEqual([]);
    db.prepare(`DELETE FROM events WHERE id = ?`).run(steerEv.id);

    // Newer prompt hides it
    const promptEv = appendEvent(db, {
      sessionId: sessA, type: 'prompt', payload: { text: 'again' }, sender: 'user', ts: NOW - 5, seq: 3,
    });
    expect(computeNeedsYou(db, NOW, makeProbe())).toEqual([]);
    db.prepare(`DELETE FROM events WHERE id = ?`).run(promptEv.id);

    // Newer status: done hides it
    appendEvent(db, {
      sessionId: sessA, type: 'status', payload: { status: 'done' }, sender: 'agent', ts: NOW - 5, seq: 3,
    });
    expect(computeNeedsYou(db, NOW, makeProbe())).toEqual([]);
  });

  it('a standalone error followed by done yields nothing', () => {
    appendEvent(db, {
      sessionId: sessA, type: 'error', payload: { message: 'transient' }, sender: 'agent', ts: NOW - 20, seq: 1,
    });
    appendEvent(db, {
      sessionId: sessA, type: 'status', payload: { status: 'done' }, sender: 'agent', ts: NOW - 10, seq: 2,
    });
    expect(computeNeedsYou(db, NOW, makeProbe())).toEqual([]);
  });

  it('usage notices manual and gave_up count; switching and waiting do not', () => {
    appendEvent(db, {
      sessionId: sessA, type: 'message',
      payload: { chunk: 'Rate limit reached; manual action needed', spawnMarker: { kind: 'usage_limit', usageLimit: { outcome: 'manual' } } },
      sender: 'agent', ts: NOW - 10, seq: 1,
    });
    appendEvent(db, {
      sessionId: sessB, type: 'message',
      payload: { chunk: 'Switching profile...', spawnMarker: { kind: 'usage_limit', usageLimit: { outcome: 'switching' } } },
      sender: 'agent', ts: NOW - 10, seq: 1,
    });
    const convC = createConversation(db, { projectId: projectA, title: 'C' }).id;
    touchConv(convC, NOW);
    const sessC = createSession(db, { id: 'sess-c', conversationId: convC, agentId: 'claude-code', agentModelId: PROFILE_ID }).id;
    appendEvent(db, {
      sessionId: sessC, type: 'message',
      payload: { chunk: 'Gave up after retries', spawnMarker: { kind: 'usage_limit', usageLimit: { outcome: 'gave_up' } } },
      sender: 'agent', ts: NOW - 5, seq: 1,
    });
    const convD = createConversation(db, { projectId: projectA, title: 'D' }).id;
    touchConv(convD, NOW);
    const sessD = createSession(db, { id: 'sess-d', conversationId: convD, agentId: 'claude-code', agentModelId: PROFILE_ID }).id;
    appendEvent(db, {
      sessionId: sessD, type: 'message',
      payload: { chunk: 'Waiting for quota', spawnMarker: { kind: 'usage_limit', usageLimit: { outcome: 'waiting' } } },
      sender: 'agent', ts: NOW - 5, seq: 1,
    });

    const items = computeNeedsYou(db, NOW, makeProbe());
    expect(items.map((i) => i.refId)).toEqual([convA, convC]);
    expect(items[0].detail).toBe('Rate limit reached; manual action needed');
    expect(items[1].detail).toBe('Gave up after retries');
  });

  it('uses status:error payload.message (e.g. server restart) as detail', () => {
    appendEvent(db, {
      sessionId: sessA, type: 'status',
      payload: { status: 'error', message: 'Interrupted by server restart' },
      sender: 'agent', ts: NOW - 10, seq: 1,
    });
    const items = computeNeedsYou(db, NOW, makeProbe());
    expect(items).toHaveLength(1);
    expect(items[0].detail).toBe('Interrupted by server restart');
  });
});

describe('computeNeedsYou — errored_child', () => {
  it('shows degenerate and stalled; hides after recovery or while parent is in flight; merges error status + failed edge into one item', () => {
    const child1 = createConversation(db, { projectId: projectA, title: 'Degenerate child' });
    touchConv(child1.id, NOW);
    const edge1 = createSpawnEdge(db, {
      parentConversationId: convA, childConversationId: child1.id, notifyParent: true,
    });
    resolveSpawnEdge(db, edge1.id, 'resolved', 'degenerate');
    db.prepare(`UPDATE spawn_edges SET resolved_at = ? WHERE id = ?`).run(NOW - 100, edge1.id);

    const child2 = createConversation(db, { projectId: projectA, title: 'Failed child' });
    touchConv(child2.id, NOW);
    const sChild2 = createSession(db, { id: 's-c2', conversationId: child2.id, agentId: 'claude-code', agentModelId: PROFILE_ID }).id;
    appendEvent(db, {
      sessionId: sChild2, type: 'status', payload: { status: 'error', message: 'CLI crashed' }, sender: 'agent', ts: NOW - 50, seq: 1,
    });
    const edge2 = createSpawnEdge(db, {
      parentConversationId: convA, childConversationId: child2.id, notifyParent: true,
    });
    resolveSpawnEdge(db, edge2.id, 'resolved', 'failed');
    db.prepare(`UPDATE spawn_edges SET resolved_at = ? WHERE id = ?`).run(NOW - 80, edge2.id);

    // Parent in flight hides both children
    expect(computeNeedsYou(db, NOW, makeProbe({
      inFlight: [{ sessionId: sessA, conversationId: convA, lastStatus: 'running' }],
    }))).toEqual([]);

    // Parent idle -> both show, and child2 is deduplicated to 1 item with newer since (NOW - 50)
    const items = computeNeedsYou(db, NOW, makeProbe());
    expect(items).toHaveLength(2);
    expect(items.find((i) => i.refId === child1.id)).toMatchObject({ kind: 'errored_child', detail: 'Delegate degenerate' });
    expect(items.find((i) => i.refId === child2.id)).toMatchObject({ kind: 'errored_child', detail: 'CLI crashed', since: NOW - 50 });

    // Recovery on child1 (newer prompt) hides it
    const sChild1 = createSession(db, { id: 's-c1', conversationId: child1.id, agentId: 'claude-code', agentModelId: PROFILE_ID }).id;
    appendEvent(db, {
      sessionId: sChild1, type: 'prompt', payload: { text: 'try again' }, sender: 'user', ts: NOW - 10, seq: 1,
    });
    const afterRecovery = computeNeedsYou(db, NOW, makeProbe());
    expect(afterRecovery.map((i) => i.refId)).toEqual([child2.id]);
  });

  it('S2: failed delegate keeps real error detail even when edge resolves after status:error', () => {
    const child = createConversation(db, { projectId: projectA, title: 'Disk full delegate' });
    touchConv(child.id, NOW);
    const sChild = createSession(db, { id: 's-c-disk', conversationId: child.id, agentId: 'claude-code', agentModelId: PROFILE_ID }).id;
    appendEvent(db, {
      sessionId: sChild, type: 'status', payload: { status: 'error', message: 'ENOSPC: disk full' }, sender: 'agent', ts: NOW - 100, seq: 1,
    });
    const edge = createSpawnEdge(db, {
      parentConversationId: convA, childConversationId: child.id, notifyParent: true,
    });
    resolveSpawnEdge(db, edge.id, 'resolved', 'failed');
    db.prepare(`UPDATE spawn_edges SET resolved_at = ? WHERE id = ?`).run(NOW - 50, edge.id);

    const items = computeNeedsYou(db, NOW, makeProbe());
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      kind: 'errored_child',
      refId: child.id,
      detail: 'ENOSPC: disk full',
      since: NOW - 50,
    });
  });

  it('S3: stalled delegate followed by status:done with cause operator_interrupt still shows', () => {
    const child = createConversation(db, { projectId: projectA, title: 'Stalled delegate' });
    touchConv(child.id, NOW);
    const sChild = createSession(db, { id: 's-c-stall', conversationId: child.id, agentId: 'claude-code', agentModelId: PROFILE_ID }).id;
    const edge = createSpawnEdge(db, {
      parentConversationId: convA, childConversationId: child.id, notifyParent: true,
    });
    resolveSpawnEdge(db, edge.id, 'resolved', 'stalled');
    db.prepare(`UPDATE spawn_edges SET resolved_at = ? WHERE id = ?`).run(NOW - 100, edge.id);
    // Stop after stall emits status:done with cause: operator_interrupt
    appendEvent(db, {
      sessionId: sChild, type: 'status', payload: { status: 'done', cause: 'operator_interrupt' }, sender: 'agent', ts: NOW - 90, seq: 1,
    });

    const items = computeNeedsYou(db, NOW, makeProbe());
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      kind: 'errored_child',
      refId: child.id,
      detail: 'Delegate stalled',
    });
  });
});

describe('computeNeedsYou — failed_handoff', () => {
  it('shows failed summary; errored first turn after handoff is failed_handoff without duplication; later turn error is errored_session', () => {
    const h1 = insertHandoff(db, {
      conversation_id: convA,
      from_profile_id: PROFILE_ID,
      to_profile_id: PROFILE_ID,
      requested_mode: 'summary',
      resolved_mode: 'transcript',
      anchor_event_id: 'e0',
      summary_id: null,
      priming_context: 'ctx',
      error: 'summariser timed out',
    });
    db.prepare(`UPDATE handoffs SET created_at = ? WHERE id = ?`).run(NOW - 100, h1.id);

    // Summary failed alone -> failed_handoff with transcript detail
    let items = computeNeedsYou(db, NOW, makeProbe());
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      kind: 'failed_handoff',
      refId: h1.id,
      detail: 'Summary failed; continued from the transcript: summariser timed out',
    });

    // Now the first turn of sessA (created_at <= h1.created_at) errors -> single failed_handoff (turn error wins, not duplicated)
    db.prepare(`UPDATE sessions SET created_at = ? WHERE id = ?`).run(NOW - 105, sessA);
    appendEvent(db, {
      sessionId: sessA, type: 'status', payload: { status: 'error', message: 'target CLI failed' }, sender: 'agent', ts: NOW - 50, seq: 1,
    });
    items = computeNeedsYou(db, NOW, makeProbe());
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      kind: 'failed_handoff',
      refId: h1.id,
      detail: 'target CLI failed',
      since: NOW - 50,
    });

    // If sessA had an earlier status:done before the error -> later turn error is errored_session (not failed_handoff)
    appendEvent(db, {
      sessionId: sessA, type: 'status', payload: { status: 'done' }, sender: 'agent', ts: NOW - 80, seq: 0,
    });
    items = computeNeedsYou(db, NOW, makeProbe());
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      kind: 'errored_session',
      refId: convA,
      detail: 'target CLI failed',
    });
  });
});

describe('computeNeedsYou — failed_timer, failed_schedule, spawn_approval, stale_task', () => {
  it('failed_timer ignores superseded timers and shows real timer errors', () => {
    const tSup = createTimer(db, {
      conversationId: convA, prompt: 'auto', profileId: PROFILE_ID, fireAtMs: NOW - 100, origin: 'auto-resume',
    });
    db.prepare(`UPDATE conversation_timers SET fired_at = ? WHERE id = ?`).run(NOW - 90, tSup.id);
    setTimerError(db, tSup.id, SUPERSEDED_TIMER_ERROR);

    const tFail = createTimer(db, {
      conversationId: convB, prompt: 'ping', profileId: PROFILE_ID, fireAtMs: NOW - 100, origin: 'operator',
    });
    db.prepare(`UPDATE conversation_timers SET fired_at = ? WHERE id = ?`).run(NOW - 80, tFail.id);
    setTimerError(db, tFail.id, 'profile unavailable');

    const items = computeNeedsYou(db, NOW, makeProbe());
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      kind: 'failed_timer',
      refId: tFail.id,
      conversationId: convB,
      detail: 'profile unavailable',
    });
  });

  it('S6: auto-resume timer failure is suppressed when chat already has a manual usage notice, while operator timer failure still shows', () => {
    appendEvent(db, {
      sessionId: sessA, type: 'message',
      payload: { chunk: 'Rate limit; manual action needed', spawnMarker: { kind: 'usage_limit', usageLimit: { outcome: 'manual' } } },
      sender: 'agent', ts: NOW - 100, seq: 1,
    });
    const autoFail = createTimer(db, {
      conversationId: convA, prompt: 'resume', profileId: PROFILE_ID, fireAtMs: NOW - 95, origin: 'auto-resume',
    });
    db.prepare(`UPDATE conversation_timers SET fired_at = ? WHERE id = ?`).run(NOW - 90, autoFail.id);
    setTimerError(db, autoFail.id, 'auto-resume delivery failed');

    let items = computeNeedsYou(db, NOW, makeProbe());
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: 'errored_session', refId: convA });

    // Operator timer on the same chat is a separate problem and still appears.
    const opFail = createTimer(db, {
      conversationId: convA, prompt: 'ping', profileId: PROFILE_ID, fireAtMs: NOW - 85, origin: 'operator',
    });
    db.prepare(`UPDATE conversation_timers SET fired_at = ? WHERE id = ?`).run(NOW - 80, opFail.id);
    setTimerError(db, opFail.id, 'operator timer failed');

    items = computeNeedsYou(db, NOW, makeProbe());
    expect(items.map((i) => i.kind)).toEqual(['errored_session', 'failed_timer']);
    expect(items[1]).toMatchObject({ refId: opFail.id, detail: 'operator timer failed' });
  });

  it('failed_schedule clears after success, ignores skipped runs, and suppresses its chat error item', () => {
    const jobId = 'job-1';
    const homeConv = createConversation(db, { projectId: projectA, title: 'Home', kind: 'schedule_home' }).id;
    db.prepare(
      `INSERT INTO schedule_jobs
         (id, project_id, name, enabled, schedule_kind, schedule_expr, timezone, overlap_policy,
          execution_mode, profile_id, home_conversation_id, prompt_template, next_fire_at, created_at, updated_at, archived)
       VALUES (?, ?, 'Nightly', 1, 'interval', '3600000', 'UTC', 'skip', 'spawn_child', ?, ?, 'run', ?, ?, ?, 0)`,
    ).run(jobId, projectA, PROFILE_ID, homeConv, NOW + 3600_000, NOW - 1000, NOW - 1000);

    // Failed run using convA, followed by a skipped run
    db.prepare(
      `INSERT INTO schedule_runs (id, job_id, conversation_id, status, fired_at, finished_at, error)
       VALUES ('run-1', ?, ?, 'failed', ?, ?, 'exit 1')`,
    ).run(jobId, convA, NOW - 500, NOW - 400);
    db.prepare(
      `INSERT INTO schedule_runs (id, job_id, conversation_id, status, fired_at, finished_at, error)
       VALUES ('run-2', ?, NULL, 'skipped', ?, ?, NULL)`,
    ).run(jobId, NOW - 200, NOW - 200);

    // convA also has a status:error -> must be suppressed in favour of failed_schedule
    appendEvent(db, {
      sessionId: sessA, type: 'status', payload: { status: 'error', message: 'crash' }, sender: 'agent', ts: NOW - 410, seq: 1,
    });

    let items = computeNeedsYou(db, NOW, makeProbe());
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      kind: 'failed_schedule',
      refId: jobId,
      conversationId: convA,
      detail: 'exit 1',
    });

    // Later succeeded run clears the failed_schedule
    db.prepare(
      `INSERT INTO schedule_runs (id, job_id, conversation_id, status, fired_at, finished_at, error)
       VALUES ('run-3', ?, ?, 'succeeded', ?, ?, NULL)`,
    ).run(jobId, convB, NOW - 100, NOW - 50);
    items = computeNeedsYou(db, NOW, makeProbe());
    expect(items.filter((i) => i.kind === 'failed_schedule')).toHaveLength(0);
  });

  it('S1: failed schedule does not suppress a later unrelated error after a new prompt (undismissed or dismissed)', () => {
    const jobId = 'job-s1';
    const homeConv = createConversation(db, { projectId: projectA, title: 'Home', kind: 'schedule_home' }).id;
    db.prepare(
      `INSERT INTO schedule_jobs
         (id, project_id, name, enabled, schedule_kind, schedule_expr, timezone, overlap_policy,
          execution_mode, profile_id, home_conversation_id, prompt_template, next_fire_at, created_at, updated_at, archived)
       VALUES (?, ?, 'ResumeJob', 1, 'interval', '3600000', 'UTC', 'skip', 'resume_conversation', ?, ?, 'run', ?, ?, ?, 0)`,
    ).run(jobId, projectA, PROFILE_ID, homeConv, NOW + 3600_000, NOW - 10_000, NOW - 10_000);
    db.prepare(
      `INSERT INTO schedule_runs (id, job_id, conversation_id, status, fired_at, finished_at, error)
       VALUES ('run-old', ?, ?, 'failed', ?, ?, 'old schedule error')`,
    ).run(jobId, convA, NOW - 5000, NOW - 4900);

    // Operator later prompts convA and it fails on a new error
    appendEvent(db, {
      sessionId: sessA, type: 'prompt', payload: { text: 'new operator prompt' }, sender: 'user', ts: NOW - 200, seq: 1,
    });
    appendEvent(db, {
      sessionId: sessA, type: 'status', payload: { status: 'error', message: 'new chat error' }, sender: 'agent', ts: NOW - 100, seq: 2,
    });

    // Undismissed schedule: both failed_schedule and the newer errored_session appear
    let items = computeNeedsYou(db, NOW, makeProbe());
    expect(items.map((i) => i.kind)).toEqual(['errored_session', 'failed_schedule']);
    expect(items[0]).toMatchObject({ refId: convA, detail: 'new chat error' });

    // Dismissed schedule: newer errored_session still appears
    dismissNeedsYouItem(db, 'failed_schedule', jobId, NOW - 4800);
    items = computeNeedsYou(db, NOW, makeProbe());
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: 'errored_session', refId: convA, detail: 'new chat error' });
  });

  it('spawn_approval hides requests older than 24h and read does not mutate DB', () => {
    const fresh = createSpawnRequest(db, {
      parentConversationId: convA, parentSessionId: sessA, role: 'Reviewer',
      prompt: 'check diff', wait: false, notifyParent: true,
    });
    db.prepare(`UPDATE spawn_requests SET created_at = ? WHERE id = ?`).run(NOW - 1000, fresh.id);

    const stale = createSpawnRequest(db, {
      parentConversationId: convA, parentSessionId: sessA, role: 'Old',
      prompt: 'old', wait: false, notifyParent: true,
    });
    db.prepare(`UPDATE spawn_requests SET created_at = ? WHERE id = ?`).run(NOW - SPAWN_REQUEST_TTL_MS - 1, stale.id);

    const items = computeNeedsYou(db, NOW, makeProbe());
    expect(items.map((i) => i.refId)).toEqual([fresh.id]);
    expect(items[0]).toMatchObject({ kind: 'spawn_approval', action: 'Review spawn' });
    // Read must not mutate stale row status
    const row = db.prepare(`SELECT status FROM spawn_requests WHERE id = ?`).get(stale.id) as { status: string };
    expect(row.status).toBe('pending');
  });

  it('stale_task: none when disabled or hours=0; includes oldest even with >500 open tasks', () => {
    const oldest = createGlobalTask(db, {
      projectId: projectA, conversationId: convA, sessionId: sessA,
      conversationTitle: 'Alpha chat', title: 'Very old task', description: '', testing: '', progress: '',
      now: NOW - 100 * 3_600_000,
    });
    // Seed 505 newer non-stale in_progress tasks
    const ins = db.prepare(
      `INSERT INTO global_tasks (id, project_id, conversation_id, session_id, title, description, testing, progress, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, '', '', '', 'in_progress', ?, ?)`,
    );
    const tx = db.transaction(() => {
      for (let i = 0; i < 505; i++) {
        ins.run(`t-${i}`, projectA, convA, sessA, `Task ${i}`, NOW - 1000, NOW - 1000);
      }
    });
    tx();

    // Disabled -> none
    updateGlobalTasksSettings(db, { enabled: false, staleAfterHours: 24 });
    expect(computeNeedsYou(db, NOW, makeProbe())).toEqual([]);

    // staleAfterHours = 0 -> none
    updateGlobalTasksSettings(db, { enabled: true, staleAfterHours: 0 });
    expect(computeNeedsYou(db, NOW, makeProbe())).toEqual([]);

    // Enabled -> oldest is returned
    updateGlobalTasksSettings(db, { enabled: true, staleAfterHours: 24 });
    const items = computeNeedsYou(db, NOW, makeProbe());
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: 'stale_task', refId: oldest.id, detail: 'No update for 100h' });
  });
});

describe('computeNeedsYou — dismissals, resilience, redaction, ordering', () => {
  it('dismissals hide then return on newer since; pre-existing errored_child dismissal still applies', () => {
    const child = createConversation(db, { projectId: projectA, title: 'Child' });
    const edge = createSpawnEdge(db, {
      parentConversationId: convB, childConversationId: child.id, notifyParent: true,
    });
    resolveSpawnEdge(db, edge.id, 'resolved', 'failed');
    db.prepare(`UPDATE spawn_edges SET resolved_at = ? WHERE id = ?`).run(NOW - 100, edge.id);

    dismissNeedsYouItem(db, 'errored_child', child.id, NOW - 100);
    expect(computeNeedsYou(db, NOW, makeProbe())).toEqual([]);

    db.prepare(`UPDATE spawn_edges SET resolved_at = ? WHERE id = ?`).run(NOW - 50, edge.id);
    expect(computeNeedsYou(db, NOW, makeProbe())).toHaveLength(1);
  });

  it('malformed payload does not throw and secrets in error text are redacted', () => {
    // Insert a malformed JSON event directly
    db.prepare(
      `INSERT INTO events (id, session_id, type, payload, sender, ts, seq)
       VALUES ('bad-ev', ?, 'status', '{not-json', 'agent', ?, 1)`,
    ).run(sessB, NOW - 10);

    const secret = 'TOP-SECRET-KEY-99999';
    setExtraRedactor((t) => t.replaceAll(secret, '[REDACTED]'));
    try {
      appendEvent(db, {
        sessionId: sessA, type: 'status',
        payload: { status: 'error', message: `Auth failed with ${secret}` },
        sender: 'agent', ts: NOW - 5, seq: 1,
      });

      const items = computeNeedsYou(db, NOW, makeProbe());
      expect(items).toHaveLength(1);
      expect(items[0].detail).not.toContain(secret);
      expect(items[0].detail).toContain('[REDACTED]');
      expect(items[0].detail).toContain('Auth failed with');
    } finally {
      setExtraRedactor(undefined);
    }
  });

  it('orders items by NEEDS_YOU_ORDER then oldest first', () => {
    enableGlobalTasks(24);
    appendEvent(db, {
      sessionId: sessA, type: 'interaction_request',
      payload: { requestId: 'r1', kind: 'permission', prompt: 'ok?', choices: [] },
      sender: 'agent', ts: NOW - 10, seq: 1,
    });
    appendEvent(db, {
      sessionId: sessB, type: 'status',
      payload: { status: 'error', message: 'err' },
      sender: 'agent', ts: NOW - 20, seq: 1,
    });
    createGlobalTask(db, {
      projectId: projectA, conversationId: convA, sessionId: sessA,
      conversationTitle: 'Alpha chat', title: 'Stale', description: '', testing: '', progress: '',
      now: NOW - 50 * 3_600_000,
    });

    const items = computeNeedsYou(db, NOW, makeProbe({
      inFlight: [{ sessionId: sessA, conversationId: convA, lastStatus: 'waiting' }],
    }));
    const kinds = items.map((i) => i.kind);
    expect(kinds).toEqual(NEEDS_YOU_ORDER.filter((k) => kinds.includes(k)));
    expect(kinds).toEqual(['waiting_interaction', 'errored_session', 'stale_task']);
  });
});
