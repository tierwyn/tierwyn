import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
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
import {
  computeNeedsYou,
  createSuperUpdateScheduler,
  dismissNeedsYouItem,
  NEEDS_YOU_ORDER,
} from './needsYou.js';

const NOW = 1_800_000_000_000;
const PROFILE_ID = 'claude-code:test-model';

let db: Database.Database;
let dataDir: string;
let superId: string;
let projectA: string;
let projectB: string;
let convA: string;
let convB: string;
let sessA: string;
let sessB: string;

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

  const superAgent = ensureDefaultSuper(db, dataDir);
  superId = superAgent.id;
  const pA = createProject(db, { name: 'Alpha', rootPath: '/tmp/ny-a' });
  const pB = createProject(db, { name: 'Beta', rootPath: '/tmp/ny-b' });
  projectA = pA.id;
  projectB = pB.id;
  upsertGrant(db, superId, projectA, 'observe');
  convA = createConversation(db, { projectId: pA.id, title: 'Alpha' }).id;
  convB = createConversation(db, { projectId: pB.id, title: 'Beta' }).id;
  sessA = createSession(db, { id: 'sess-a', conversationId: convA, agentId: 'claude-code', agentModelId: PROFILE_ID }).id;
  sessB = createSession(db, { id: 'sess-b', conversationId: convB, agentId: 'claude-code', agentModelId: PROFILE_ID }).id;
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

describe('computeNeedsYou', () => {
  it('counts an unresolved interaction in a granted project', () => {
    appendEvent(db, {
      sessionId: sessA, type: 'interaction_request',
      payload: { requestId: 'r1', kind: 'permission', prompt: 'ok?', choices: [] },
      sender: 'agent', ts: NOW, seq: 1,
    });
    const dto = computeNeedsYou(db, superId, NOW, (sid) => sid === sessA);
    expect(dto.items.filter((i) => i.kind === 'waiting_interaction')).toHaveLength(1);
    expect(dto.counts.waiting_interaction).toBe(1);
  });

  it('drops a resolved interaction', () => {
    appendEvent(db, {
      sessionId: sessA, type: 'interaction_request',
      payload: { requestId: 'r1', kind: 'permission', prompt: 'ok?', choices: [] },
      sender: 'agent', ts: NOW, seq: 1,
    });
    appendEvent(db, {
      sessionId: sessA, type: 'interaction_resolved',
      payload: { requestId: 'r1', selection: ['allow'], resolution: 'answered' },
      sender: 'user', ts: NOW + 1, seq: 2,
    });
    const dto = computeNeedsYou(db, superId, NOW + 2, (sid) => sid === sessA);
    expect(dto.counts.waiting_interaction).toBe(0);
  });

  it('ignores an unresolved interaction in an ungranted project', () => {
    appendEvent(db, {
      sessionId: sessB, type: 'interaction_request',
      payload: { requestId: 'r2', kind: 'permission', prompt: 'ok?', choices: [] },
      sender: 'agent', ts: NOW, seq: 1,
    });
    const dto = computeNeedsYou(db, superId, NOW, (sid) => sid === sessB);
    expect(dto.counts.waiting_interaction).toBe(0);
  });

  it('counts a failed spawn edge as errored_child', () => {
    const child = createConversation(db, { projectId: projectA, title: 'Child' });
    const edge = createSpawnEdge(db, {
      parentConversationId: convA, childConversationId: child.id, notifyParent: true,
    });
    resolveSpawnEdge(db, edge.id, 'resolved', 'failed');
    const dto = computeNeedsYou(db, superId, Date.now(), () => false);
    expect(dto.counts.errored_child).toBe(1);
    expect(dto.items.some((i) => i.kind === 'errored_child' && i.refId === child.id)).toBe(true);
  });

  it('hides an errored_child after dismiss', () => {
    const child = createConversation(db, { projectId: projectA, title: 'Child' });
    const edge = createSpawnEdge(db, {
      parentConversationId: convA, childConversationId: child.id, notifyParent: true,
    });
    resolveSpawnEdge(db, edge.id, 'resolved', 'failed');
    const now = Date.now();
    const before = computeNeedsYou(db, superId, now, () => false);
    expect(before.counts.errored_child).toBe(1);
    dismissNeedsYouItem(db, 'errored_child', child.id, now);
    const after = computeNeedsYou(db, superId, now, () => false);
    expect(after.counts.errored_child).toBe(0);
    expect(after.items.some((i) => i.kind === 'errored_child' && i.refId === child.id)).toBe(false);
  });

  it('shows an errored_child again when it errors after dismiss', () => {
    const child = createConversation(db, { projectId: projectA, title: 'Child' });
    const edge = createSpawnEdge(db, {
      parentConversationId: convA, childConversationId: child.id, notifyParent: true,
    });
    resolveSpawnEdge(db, edge.id, 'resolved', 'failed');
    const dismissedAt = Date.now();
    dismissNeedsYouItem(db, 'errored_child', child.id, dismissedAt);
    expect(computeNeedsYou(db, superId, dismissedAt, () => false).counts.errored_child).toBe(0);
    const reerroredAt = dismissedAt + 1;
    db.prepare(`UPDATE spawn_edges SET resolved_at = ? WHERE id = ?`).run(reerroredAt, edge.id);
    const dto = computeNeedsYou(db, superId, reerroredAt, () => false);
    expect(dto.counts.errored_child).toBe(1);
    expect(dto.items.some((i) => i.kind === 'errored_child' && i.refId === child.id)).toBe(true);
  });

  it('hides a stale_task after dismiss', () => {
    const task = createGlobalTask(db, {
      projectId: projectA, conversationId: convA, sessionId: sessA,
      conversationTitle: 'Alpha', title: 'Stale', description: '', testing: '', progress: '',
      now: NOW - 50 * 3_600_000,
    });
    expect(computeNeedsYou(db, superId, NOW, () => false).counts.stale_task).toBe(1);
    dismissNeedsYouItem(db, 'stale_task', task.id, NOW);
    expect(computeNeedsYou(db, superId, NOW, () => false).counts.stale_task).toBe(0);
  });

  it('fills action and detail per kind', () => {
    appendEvent(db, {
      sessionId: sessA, type: 'interaction_request',
      payload: { requestId: 'p1', kind: 'permission', prompt: 'Run rm?', choices: [] },
      sender: 'agent', ts: NOW, seq: 1,
    });
    appendEvent(db, {
      sessionId: sessA, type: 'interaction_request',
      payload: {
        requestId: 'q1', kind: 'question', prompt: '', choices: [],
        questions: [{ prompt: 'Which DB?' }, { prompt: 'Which port?' }],
      },
      sender: 'agent', ts: NOW, seq: 2,
    });
    const child = createConversation(db, { projectId: projectA, title: 'Child' });
    const edge = createSpawnEdge(db, {
      parentConversationId: convA, childConversationId: child.id, notifyParent: true,
    });
    resolveSpawnEdge(db, edge.id, 'resolved', 'stalled');
    db.prepare(`UPDATE spawn_edges SET resolved_at = ? WHERE id = ?`).run(NOW, edge.id);
    createGlobalTask(db, {
      projectId: projectA, conversationId: convA, sessionId: sessA,
      conversationTitle: 'Alpha', title: 'Stale', description: '', testing: '', progress: '',
      now: NOW - 50 * 3_600_000,
    });
    const items = computeNeedsYou(db, superId, NOW, (sid) => sid === sessA).items;
    const by = (refId: string) => items.find((i) => i.refId === refId);
    expect(by('p1')).toMatchObject({ action: 'Allow or deny', detail: 'Run rm?' });
    expect(by('q1')).toMatchObject({ action: 'Answer question', detail: 'Which DB? (+1 more)' });
    expect(by(child.id)).toMatchObject({ action: 'Review error', detail: 'Child stalled' });
    expect(items.find((i) => i.kind === 'stale_task')).toMatchObject({ detail: 'No update for 50h' });
  });

  it('orders items by NEEDS_YOU_ORDER then since', () => {
    appendEvent(db, {
      sessionId: sessA, type: 'interaction_request',
      payload: { requestId: 'r1', kind: 'permission', prompt: 'ok?', choices: [] },
      sender: 'agent', ts: NOW, seq: 1,
    });
    const child = createConversation(db, { projectId: projectA, title: 'Child' });
    const edge = createSpawnEdge(db, {
      parentConversationId: convA, childConversationId: child.id, notifyParent: true,
    });
    resolveSpawnEdge(db, edge.id, 'resolved', 'failed');
    createGlobalTask(db, {
      projectId: projectA, conversationId: convA, sessionId: sessA,
      conversationTitle: 'Alpha', title: 'Stale', description: '', testing: '', progress: '',
      now: NOW - 50 * 3_600_000,
    });
    const dto = computeNeedsYou(db, superId, NOW, (sid) => sid === sessA);
    const kinds = [...new Set(dto.items.map((i) => i.kind))];
    const order = NEEDS_YOU_ORDER.filter((k) => kinds.includes(k));
    expect(kinds).toEqual(order);
    expect(kinds[0]).toBe('waiting_interaction');
    expect(kinds.at(-1)).toBe('stale_task');
  });
});

describe('createSuperUpdateScheduler', () => {
  it('broadcasts once for 5 pokes inside 2s and skips when nothing changed', () => {
    vi.useFakeTimers();
    const broadcasts: unknown[] = [];
    const sched = createSuperUpdateScheduler({
      getDb: () => db,
      broadcastAll: (f) => { broadcasts.push(f); },
      debounceMs: 2000,
      isLiveSession: () => false,
    });
    for (let i = 0; i < 5; i++) sched.poke();
    vi.advanceTimersByTime(2000);
    expect(broadcasts).toHaveLength(1);
    sched.poke();
    vi.advanceTimersByTime(2000);
    expect(broadcasts).toHaveLength(1);
    sched.stop();
    vi.useRealTimers();
  });

  it('broadcasts one super_updated frame per Super with independent dedupe', () => {
    vi.useFakeTimers();
    const superB = createSuper(db, dataDir, { name: 'Beta', profileId: null });
    const broadcasts: Array<{ type: string; superId: string; needsYou: number }> = [];
    const sched = createSuperUpdateScheduler({
      getDb: () => db,
      broadcastAll: (f) => { broadcasts.push(f as never); },
      debounceMs: 100,
      isLiveSession: () => false,
    });
    sched.poke();
    vi.advanceTimersByTime(100);
    expect(broadcasts.map((b) => b.superId)).toEqual([superId, superB.id]);
    // Second poke with no changes -> deduped for both
    sched.poke();
    vi.advanceTimersByTime(100);
    expect(broadcasts).toHaveLength(2);
    sched.stop();
    vi.useRealTimers();
  });
});
