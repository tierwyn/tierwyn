import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import express from 'express';
import type { Server } from 'http';
import { mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { openDb, setDb, getDb } from '../db/index.js';
import { runMigrations } from '../db/migrate.js';
import { migrations } from '../db/migrations/index.js';
import { seedDefaultSettings } from '../db/seed.js';
import { getProject } from '../repositories/projects.js';
import { createIsolatedProject } from '../repositories/isolated.js';
import { createConversation, getConversation, listConversations } from '../repositories/conversations.js';
import { createSession } from '../repositories/sessions.js';
import { appendEvent } from '../repositories/events.js';
import { insertBtw, completeBtw } from '../repositories/btw.js';
import { registerConversationMutationRoutes } from './conversations.js';
import { registerConversationBulkRoutes } from './conversationsBulk.js';
import { registerScheduleRoutes } from './schedules.js';
import { registerBtwRoutes } from './btw.js';

let server: Server;
let base: string;
let dataDir: string;
let assistantId: string;
let inboxConvId: string;

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'tierwyn-iso-policy-'));
  const db = openDb(':memory:');
  runMigrations(db, migrations);
  seedDefaultSettings(db);
  setDb(db);

  const asst = createIsolatedProject(db, dataDir, { name: 'Research' });
  assistantId = asst.id;
  inboxConvId = asst.assistantConversationId!;

  const app = express();
  app.use(express.json());
  app.post('/conversations', (req, res) => {
    const { projectId, title } = req.body as { projectId?: string; title?: string };
    if (!projectId || !title) { res.status(400).json({ error: 'projectId and title required' }); return; }
    if (getProject(db, projectId)?.kind === 'isolated') {
      res.status(409).json({ error: 'assistant_single_conversation' });
      return;
    }
    res.json({ conversation: createConversation(db, { projectId, title }) });
  });
  registerConversationMutationRoutes(app, getDb);
  registerConversationBulkRoutes(app, {
    getDb,
    sessionManager: {
      inFlightSessionForConversation: () => undefined,
      reapParkedSessions: async () => {},
    } as never,
    broadcastAll: () => {},
  });
  registerScheduleRoutes(app, {
    getDb,
    broadcastAll: () => {},
    runNow: async () => ({ ok: true }),
    reapRunSessions: async () => {},
  } as never);
  registerBtwRoutes(app, {
    getDb,
    sessionManager: {} as never,
    isAuthed: () => true,
  });

  await new Promise<void>((r) => { server = app.listen(0, () => r()); });
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterEach(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  rmSync(dataDir, { recursive: true, force: true });
});

async function post(path: string, body: unknown) {
  const res = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return {
    status: res.status,
    body: await res.json().catch(() => null) as { error?: string; conversation?: { id: string; archived?: boolean } } | null,
  };
}

async function patch(path: string, body: unknown) {
  const res = await fetch(`${base}${path}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return {
    status: res.status,
    body: await res.json().catch(() => null) as { error?: string } | null,
  };
}

describe('Private Assistant single-inbox conversation policy', () => {
  it('POST /conversations into an isolated project returns 409 assistant_single_conversation', async () => {
    const res = await post('/conversations', { projectId: assistantId, title: 'Second chat' });
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: 'assistant_single_conversation' });
  });

  it('PATCH /conversations/:id archived:true on assistant inbox returns 409 assistant_inbox', async () => {
    const res = await patch(`/conversations/${inboxConvId}`, { archived: true });
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: 'assistant_inbox' });
    expect(getConversation(getDb(), inboxConvId)?.archived).toBeFalsy();
  });

  it('POST /conversations/:id/fork on an isolated inbox creates an archived/hidden side thread', async () => {
    const db = getDb();
    const sess = createSession(db, { id: 's-fork-1', conversationId: inboxConvId });
    const ev = appendEvent(db, {
      sessionId: sess.id,
      type: 'prompt',
      sender: 'user',
      seq: 0,
      ts: Date.now(),
      payload: { text: 'hello' },
    });

    const res = await post(`/conversations/${inboxConvId}/fork`, { eventId: ev.id, title: 'Side branch' });
    expect(res.status).toBe(200);
    expect(res.body?.conversation?.id).toBeTruthy();
    expect(res.body?.conversation?.archived).toBe(true);
    expect(getConversation(db, res.body!.conversation!.id)?.archived).toBe(true);
  });

  it('POST /conversations/:id/btw/:btwId/fork on an isolated inbox creates an archived/hidden side thread', async () => {
    const db = getDb();
    const btw = insertBtw(db, {
      parentConvId: inboxConvId,
      question: 'What was that?',
      agentId: 'claude-code',
    });
    completeBtw(db, btw.id, { answer: 'It was a test.' });

    const res = await post(`/conversations/${inboxConvId}/btw/${btw.id}/fork`, {});
    expect(res.status).toBe(200);
    expect(res.body?.conversation?.id).toBeTruthy();
    expect(res.body?.conversation?.archived).toBe(true);
    expect(getConversation(db, res.body!.conversation!.id)?.archived).toBe(true);
  });

  it('POST /conversations/bulk archive on assistant inbox returns assistant_inbox and leaves it unarchived (I4)', async () => {
    const res = await post('/conversations/bulk', { action: 'archive', ids: [inboxConvId] });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      results: [{ id: inboxConvId, ok: false, error: 'assistant_inbox' }],
    });
    expect(getConversation(getDb(), inboxConvId)?.archived).toBeFalsy();
  });

  it('POST /projects/:id/schedules on an isolated project returns 409 assistant_single_conversation without creating conversations (I4)', async () => {
    const before = listConversations(getDb(), assistantId, { includeArchived: true }).length;
    const res = await post(`/projects/${assistantId}/schedules`, {
      name: 'blocked-job',
      timezone: 'UTC',
      scheduleKind: 'interval',
      scheduleExpr: JSON.stringify({ everyMs: 3_600_000, anchor: Date.now() }),
      profileId: 'claude-code:sonnet-4.6',
      promptTemplate: 'hi',
    });
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: 'assistant_single_conversation' });
    expect(listConversations(getDb(), assistantId, { includeArchived: true }).length).toBe(before);
  });
});
