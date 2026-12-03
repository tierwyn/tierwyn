import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { runMigrations } from './db/migrate.js';
import { migrations } from './db/migrations/index.js';
import { createProject } from './repositories/projects.js';
import { createConversation } from './repositories/conversations.js';
import { createSession } from './repositories/sessions.js';
import { appendEvent } from './repositories/events.js';
import { createSpawnEdge } from './repositories/spawnEdges.js';
import { computeSubtreeTime, _resetSubtreeTimeCache } from './subtreeTime.js';
import { computeSubtreeTimeline, _resetSubtreeTimelineCache } from './subtreeTimeline.js';

describe('computeSubtreeTimeline', () => {
  let db: Database.Database;
  let projectId: string;

  beforeEach(() => {
    _resetSubtreeTimeCache();
    _resetSubtreeTimelineCache();
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    runMigrations(db, migrations);
    const p = createProject(db, { name: 'P', rootPath: '/p' });
    projectId = p.id;
  });

  function seedAgent(id: string, type: string, modelId: string, modelLabel: string): void {
    db.prepare(
      `INSERT INTO agents (id, type, label, description, env_vars, created_at) VALUES (?,?,?,?,?,?)`,
    ).run(id, type, type, '', '{}', 0);
    db.prepare(
      `INSERT INTO agent_models (id, agent_id, model_name, label, created_at) VALUES (?,?,?,?,?)`,
    ).run(modelId, id, modelId, modelLabel, 0);
  }

  it('matches computeSubtreeTime workedMs and turn counts on every node (invariant)', async () => {
    const root = createConversation(db, { projectId, title: 'Root' });
    const child = createConversation(db, { projectId, title: 'Child', parentConversationId: root.id });
    const grand = createConversation(db, { projectId, title: 'Grand', parentConversationId: child.id });

    createSession(db, { id: 's-root', conversationId: root.id });
    createSession(db, { id: 's-child', conversationId: child.id });
    createSession(db, { id: 's-grand', conversationId: grand.id });

    appendEvent(db, { sessionId: 's-root', type: 'prompt', payload: {}, sender: 'user', ts: 1000, seq: 1 });
    appendEvent(db, { sessionId: 's-root', type: 'message', payload: {}, sender: 'agent', ts: 3000, seq: 2 });
    appendEvent(db, { sessionId: 's-root', type: 'status', payload: { status: 'done' }, sender: 'agent', ts: 3500, seq: 3 });
    appendEvent(db, { sessionId: 's-root', type: 'prompt', payload: {}, sender: 'user', ts: 8000, seq: 4 });
    appendEvent(db, { sessionId: 's-root', type: 'message', payload: {}, sender: 'agent', ts: 9000, seq: 5 });

    appendEvent(db, { sessionId: 's-child', type: 'prompt', payload: {}, sender: 'user', ts: 2000, seq: 1 });
    appendEvent(db, { sessionId: 's-child', type: 'message', payload: {}, sender: 'agent', ts: 5000, seq: 2 });

    appendEvent(db, { sessionId: 's-grand', type: 'prompt', payload: {}, sender: 'user', ts: 2500, seq: 1 });
    appendEvent(db, { sessionId: 's-grand', type: 'message', payload: {}, sender: 'agent', ts: 4500, seq: 2 });

    const time = await computeSubtreeTime(db, root.id);
    const timeline = await computeSubtreeTimeline(db, root.id);

    expect(timeline.nodes).toHaveLength(time.nodes.length);
    for (const node of timeline.nodes) {
      const base = time.nodes.find((n) => n.conversationId === node.conversationId);
      expect(base).toBeDefined();
      const sumWorked = node.timelineTurns.reduce((s, t) => s + t.workedMs, 0);
      expect(sumWorked).toBe(base!.workedMs);
      expect(node.timelineTurns.length).toBe(base!.turns);
      expect(node.workedMs).toBe(base!.workedMs);
      expect(node.turns).toBe(base!.turns);
    }
  });

  it('builds root + child + grandchild with depths, spawn meta, and turn bars', async () => {
    seedAgent('claude-code', 'claude-code', 'm-opus', 'Claude Opus 5.5');
    const root = createConversation(db, { projectId, title: 'Root', designation: 'orchestrator' });
    const child = createConversation(db, { projectId, title: 'Child', parentConversationId: root.id, designation: 'planner' });
    const grand = createConversation(db, { projectId, title: 'Grand', parentConversationId: child.id, designation: 'research' });
    db.prepare('UPDATE conversations SET description = ? WHERE id = ?').run('Plan the API', child.id);

    const edge = createSpawnEdge(db, {
      parentConversationId: root.id,
      childConversationId: child.id,
      role: 'Claude Opus 5.5',
      notifyParent: true,
    });
    db.prepare('UPDATE spawn_edges SET created_at = ? WHERE id = ?').run(1800, edge.id);

    createSession(db, { id: 's-root', conversationId: root.id, agentId: 'claude-code', agentModelId: 'm-opus' });
    createSession(db, { id: 's-child', conversationId: child.id, agentId: 'claude-code', agentModelId: 'm-opus' });
    createSession(db, { id: 's-grand', conversationId: grand.id, agentId: 'claude-code', agentModelId: 'm-opus' });

    appendEvent(db, { sessionId: 's-root', type: 'prompt', payload: {}, sender: 'user', ts: 1000, seq: 1 });
    appendEvent(db, { sessionId: 's-root', type: 'message', payload: {}, sender: 'agent', ts: 3000, seq: 2 });
    appendEvent(db, { sessionId: 's-root', type: 'status', payload: { status: 'done' }, sender: 'agent', ts: 3200, seq: 3 });

    appendEvent(db, { sessionId: 's-child', type: 'prompt', payload: {}, sender: 'user', ts: 2000, seq: 1 });
    appendEvent(db, { sessionId: 's-child', type: 'message', payload: {}, sender: 'agent', ts: 5000, seq: 2 });
    appendEvent(db, { sessionId: 's-child', type: 'status', payload: { status: 'done' }, sender: 'agent', ts: 5100, seq: 3 });

    appendEvent(db, { sessionId: 's-grand', type: 'prompt', payload: {}, sender: 'user', ts: 2500, seq: 1 });
    appendEvent(db, { sessionId: 's-grand', type: 'message', payload: {}, sender: 'agent', ts: 4500, seq: 2 });
    appendEvent(db, { sessionId: 's-grand', type: 'status', payload: { status: 'done' }, sender: 'agent', ts: 4600, seq: 3 });

    const res = await computeSubtreeTimeline(db, root.id);
    expect(res.rootConversationId).toBe(root.id);
    expect(res.nodes).toHaveLength(3);
    expect(res.startTs).toBe(1000);
    expect(res.endTs).toBe(5100);

    expect(res.nodes[0]).toMatchObject({
      conversationId: root.id,
      parentConversationId: null,
      depth: 0,
      designation: 'orchestrator',
      spawnRole: null,
      spawnedAt: null,
      agentType: 'claude-code',
      modelLabel: 'Claude Opus 5.5',
    });
    expect(res.nodes[1]).toMatchObject({
      conversationId: child.id,
      parentConversationId: root.id,
      depth: 1,
      description: 'Plan the API',
      designation: 'planner',
      spawnRole: 'Claude Opus 5.5',
      spawnedAt: 1800,
      agentType: 'claude-code',
    });
    expect(res.nodes[2]).toMatchObject({
      conversationId: grand.id,
      depth: 2,
      parentConversationId: child.id,
    });

    expect(res.nodes[0].timelineTurns).toHaveLength(1);
    expect(res.nodes[0].timelineTurns[0]).toMatchObject({
      index: 1,
      startTs: 1000,
      endTs: 3200,
      status: 'done',
      modelLabel: 'Claude Opus 5.5',
    });
  });

  it('marks an error-status turn as error', async () => {
    const c = createConversation(db, { projectId, title: 'C' });
    createSession(db, { id: 's1', conversationId: c.id });
    appendEvent(db, { sessionId: 's1', type: 'prompt', payload: {}, sender: 'user', ts: 1000, seq: 1 });
    appendEvent(db, { sessionId: 's1', type: 'message', payload: {}, sender: 'agent', ts: 2000, seq: 2 });
    appendEvent(db, { sessionId: 's1', type: 'status', payload: { status: 'error' }, sender: 'agent', ts: 2500, seq: 3 });

    const res = await computeSubtreeTimeline(db, c.id);
    expect(res.nodes[0].timelineTurns).toEqual([
      expect.objectContaining({
        index: 1,
        startTs: 1000,
        endTs: 2500,
        status: 'error',
        workedMs: 1500,
      }),
    ]);
  });

  it('keeps error when a late park idle follows it in the same turn', async () => {
    const c = createConversation(db, { projectId, title: 'C' });
    createSession(db, { id: 's1', conversationId: c.id });
    appendEvent(db, { sessionId: 's1', type: 'prompt', payload: {}, sender: 'user', ts: 1000, seq: 1 });
    appendEvent(db, { sessionId: 's1', type: 'status', payload: { status: 'error' }, sender: 'agent', ts: 2000, seq: 2 });
    appendEvent(db, { sessionId: 's1', type: 'status', payload: { status: 'idle' }, sender: 'agent', ts: 9000, seq: 3 });

    const res = await computeSubtreeTimeline(db, c.id);
    expect(res.nodes[0].timelineTurns[0]).toMatchObject({ status: 'error', endTs: 2000 });
  });

  it('pairs an approval wait inside a turn', async () => {
    const c = createConversation(db, { projectId, title: 'C' });
    createSession(db, { id: 's1', conversationId: c.id });
    appendEvent(db, { sessionId: 's1', type: 'prompt', payload: {}, sender: 'user', ts: 1000, seq: 1 });
    appendEvent(db, { sessionId: 's1', type: 'interaction_request', payload: {}, sender: 'agent', ts: 2000, seq: 2 });
    appendEvent(db, { sessionId: 's1', type: 'interaction_resolved', payload: {}, sender: 'user', ts: 5000, seq: 3 });
    appendEvent(db, { sessionId: 's1', type: 'message', payload: {}, sender: 'agent', ts: 6000, seq: 4 });
    appendEvent(db, { sessionId: 's1', type: 'status', payload: { status: 'done' }, sender: 'agent', ts: 6100, seq: 5 });

    const res = await computeSubtreeTimeline(db, c.id);
    const turn = res.nodes[0].timelineTurns[0];
    expect(turn.waits).toEqual([[2000, 5000]]);
    expect(turn.workedMs).toBe(2100); // 1000 before + 1100 after
    expect(turn.status).toBe('done');
  });

  it('marks an unsettled turn as interrupted', async () => {
    const c = createConversation(db, { projectId, title: 'C' });
    createSession(db, { id: 's1', conversationId: c.id });
    appendEvent(db, { sessionId: 's1', type: 'prompt', payload: {}, sender: 'user', ts: 1000, seq: 1 });
    appendEvent(db, { sessionId: 's1', type: 'message', payload: {}, sender: 'agent', ts: 2000, seq: 2 });

    const res = await computeSubtreeTimeline(db, c.id);
    expect(res.nodes[0].timelineTurns[0]).toMatchObject({
      status: 'interrupted',
      startTs: 1000,
      endTs: 2000,
      workedMs: 1000,
    });
  });

  it('numbers turns across two sessions in one conversation by start time', async () => {
    seedAgent('cursor', 'cursor', 'm-grok', 'Cursor Grok 4.6');
    seedAgent('claude-code', 'claude-code', 'm-opus', 'Claude Opus 5.5');
    const c = createConversation(db, { projectId, title: 'C' });
    createSession(db, { id: 'sA', conversationId: c.id, agentId: 'claude-code', agentModelId: 'm-opus' });
    createSession(db, { id: 'sB', conversationId: c.id, agentId: 'cursor', agentModelId: 'm-grok' });

    appendEvent(db, { sessionId: 'sA', type: 'prompt', payload: {}, sender: 'user', ts: 1000, seq: 1 });
    appendEvent(db, { sessionId: 'sA', type: 'message', payload: {}, sender: 'agent', ts: 2000, seq: 2 });
    appendEvent(db, { sessionId: 'sA', type: 'status', payload: { status: 'done' }, sender: 'agent', ts: 2100, seq: 3 });

    appendEvent(db, { sessionId: 'sB', type: 'prompt', payload: {}, sender: 'user', ts: 3000, seq: 1 });
    appendEvent(db, { sessionId: 'sB', type: 'message', payload: {}, sender: 'agent', ts: 4000, seq: 2 });
    appendEvent(db, { sessionId: 'sB', type: 'status', payload: { status: 'idle' }, sender: 'agent', ts: 4100, seq: 3 });

    const res = await computeSubtreeTimeline(db, c.id);
    expect(res.nodes[0].timelineTurns).toHaveLength(2);
    expect(res.nodes[0].timelineTurns[0]).toMatchObject({
      index: 1,
      startTs: 1000,
      modelLabel: 'Claude Opus 5.5',
      status: 'done',
    });
    expect(res.nodes[0].timelineTurns[1]).toMatchObject({
      index: 2,
      startTs: 3000,
      modelLabel: 'Cursor Grok 4.6',
      status: 'done',
    });
    expect(res.nodes[0].agentType).toBe('cursor');
    expect(res.nodes[0].modelLabel).toBe('Cursor Grok 4.6');
    expect(res.nodes[0].timelineTurns.reduce((s, t) => s + t.workedMs, 0)).toBe(res.nodes[0].workedMs);
    expect(res.nodes[0].timelineTurns.length).toBe(res.nodes[0].turns);
  });

  it('rebases depths to 0 when rooted at a mid-tree child', async () => {
    const root = createConversation(db, { projectId, title: 'Root' });
    const child = createConversation(db, { projectId, title: 'Child', parentConversationId: root.id });
    const grand = createConversation(db, { projectId, title: 'Grand', parentConversationId: child.id });

    createSession(db, { id: 's-root', conversationId: root.id });
    createSession(db, { id: 's-child', conversationId: child.id });
    createSession(db, { id: 's-grand', conversationId: grand.id });

    appendEvent(db, { sessionId: 's-root', type: 'prompt', payload: {}, sender: 'user', ts: 1000, seq: 1 });
    appendEvent(db, { sessionId: 's-root', type: 'message', payload: {}, sender: 'agent', ts: 2000, seq: 2 });
    appendEvent(db, { sessionId: 's-child', type: 'prompt', payload: {}, sender: 'user', ts: 1500, seq: 1 });
    appendEvent(db, { sessionId: 's-child', type: 'message', payload: {}, sender: 'agent', ts: 2500, seq: 2 });
    appendEvent(db, { sessionId: 's-grand', type: 'prompt', payload: {}, sender: 'user', ts: 1800, seq: 1 });
    appendEvent(db, { sessionId: 's-grand', type: 'message', payload: {}, sender: 'agent', ts: 2200, seq: 2 });

    const res = await computeSubtreeTimeline(db, child.id);
    expect(res.rootConversationId).toBe(child.id);
    expect(res.nodes.map((n) => n.conversationId)).toEqual([child.id, grand.id]);
    expect(res.nodes[0].depth).toBe(0);
    expect(res.nodes[0].parentConversationId).toBe(null);
    expect(res.nodes[1].depth).toBe(1);
    expect(res.nodes[1].parentConversationId).toBe(child.id);
    expect(res.descendantCount).toBe(1);
  });

  it('shares one inflight promise for concurrent calls on the same root', async () => {
    const c = createConversation(db, { projectId, title: 'C' });
    createSession(db, { id: 's1', conversationId: c.id });
    appendEvent(db, { sessionId: 's1', type: 'prompt', payload: {}, sender: 'user', ts: 1000, seq: 1 });
    appendEvent(db, { sessionId: 's1', type: 'message', payload: {}, sender: 'agent', ts: 2000, seq: 2 });

    const p1 = computeSubtreeTimeline(db, c.id);
    const p2 = computeSubtreeTimeline(db, c.id);
    expect(p1).toBe(p2);
    const [a, b] = await Promise.all([p1, p2]);
    expect(a).toEqual(b);
  });

  it('leaves an open wait ending at the turn endTs', async () => {
    const c = createConversation(db, { projectId, title: 'C' });
    createSession(db, { id: 's1', conversationId: c.id });
    appendEvent(db, { sessionId: 's1', type: 'prompt', payload: {}, sender: 'user', ts: 1000, seq: 1 });
    appendEvent(db, { sessionId: 's1', type: 'interaction_request', payload: {}, sender: 'agent', ts: 1500, seq: 2 });
    appendEvent(db, { sessionId: 's1', type: 'message', payload: {}, sender: 'agent', ts: 2000, seq: 3 });

    const res = await computeSubtreeTimeline(db, c.id);
    const turn = res.nodes[0].timelineTurns[0];
    expect(turn.waits).toEqual([[1500, turn.endTs]]);
    expect(turn.status).toBe('interrupted');
  });
});
