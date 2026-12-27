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
import { createProject } from '../repositories/projects.js';
import { createConversation, getConversation } from '../repositories/conversations.js';
import { createSession } from '../repositories/sessions.js';
import { appendEvent } from '../repositories/events.js';
import { insertBtw, completeBtw } from '../repositories/btw.js';
import { ensureDefaultSuper, getSuperByProjectId } from '../repositories/super.js';
import { saveTemplate } from '../repositories/settings.js';
import { saveCapabilityProfile } from '../repositories/capabilityProfiles.js';
import { registerConversationMutationRoutes } from './conversations.js';
import { registerBtwRoutes } from './btw.js';

let server: Server;
let base: string;
let dataDir: string;
let superConvId: string;
let superProjectId: string;
let regularConvId: string;
let regularProjectId: string;

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'tierwyn-super-policy-'));
  const db = openDb(':memory:');
  runMigrations(db, migrations);
  seedDefaultSettings(db);
  setDb(db);
  saveTemplate(db, { name: 'team', roles: [] });
  saveCapabilityProfile(db, { id: 'minimal', label: 'Minimal', plugins: [], usage: false });
  const superAgent = ensureDefaultSuper(db, dataDir)!;
  superProjectId = superAgent.projectId;
  superConvId = superAgent.conversationId!;
  const regular = createProject(db, { name: 'App', rootPath: '/tmp/app' });
  regularProjectId = regular.id;
  regularConvId = createConversation(db, { projectId: regular.id, title: 'plain' }).id;
  const app = express();
  app.use(express.json());
  app.post('/conversations', (req, res) => {
    const { projectId, title, templateName, capabilityProfile } = req.body as {
      projectId?: string; title?: string; templateName?: string; capabilityProfile?: string;
    };
    if (!projectId || !title) { res.status(400).json({ error: 'projectId and title required' }); return; }
    if (getSuperByProjectId(db, projectId)) {
      res.status(409).json({ error: 'super_single_thread' });
      return;
    }
    res.json({ conversation: createConversation(db, { projectId, title, templateName, capabilityProfile }) });
  });
  registerConversationMutationRoutes(app, getDb);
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

async function patch(id: string, body: unknown) {
  const res = await fetch(`${base}/conversations/${id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => null) as { error?: string } | null };
}

async function post(path: string, body: unknown) {
  const res = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => null) as { error?: string; conversation?: { id: string; title?: string; templateName?: string; capabilityProfile?: string } } | null };
}

async function del(path: string) {
  const res = await fetch(`${base}${path}`, { method: 'DELETE' });
  return { status: res.status, body: await res.json().catch(() => null) as { error?: string; ok?: boolean } | null };
}

describe('PATCH Super conversation policy fields', () => {
  it('409s templateName, capabilityProfile, mcpServers, and sandbox on Super chats', async () => {
    expect((await patch(superConvId, { templateName: 'team' })).status).toBe(409);
    expect((await patch(superConvId, { capabilityProfile: 'minimal' })).status).toBe(409);
    expect((await patch(superConvId, { mcpServers: [] })).status).toBe(409);
    expect((await patch(superConvId, { sandbox: 'on' })).status).toBe(409);
    expect(getConversation(getDb(), superConvId)?.templateName).toBeUndefined();
    expect(getConversation(getDb(), superConvId)?.capabilityProfile).toBeUndefined();
    expect(getConversation(getDb(), superConvId)?.mcpServers).toBeUndefined();
    expect(getConversation(getDb(), superConvId)?.sandbox).toBeUndefined();
  });

  it('still allows title and effort on Super chats, and policy fields on regular chats', async () => {
    expect((await patch(superConvId, { title: 'Pinned Overseer' })).status).toBe(200);
    expect(getConversation(getDb(), superConvId)?.title).toBe('Pinned Overseer');
    expect((await patch(superConvId, { effort: 'high' })).status).toBe(200);
    expect((await patch(regularConvId, { templateName: 'team' })).status).toBe(200);
    expect((await patch(regularConvId, { sandbox: 'on' })).status).toBe(200);
  });

  it('409s a move into (super_single_thread) or out of the Super project', async () => {
    const into = await patch(regularConvId, { projectId: superProjectId });
    expect(into.status).toBe(409);
    expect(into.body?.error).toBe('super_single_thread');
    expect(getConversation(getDb(), regularConvId)?.projectId).toBe(regularProjectId);

    const out = await patch(superConvId, { projectId: regularProjectId });
    expect(out.status).toBe(409);
    expect(out.body?.error).toBe('Coordinator conversations cannot be moved');
    expect(getConversation(getDb(), superConvId)?.projectId).toBe(superProjectId);
  });

  it('409s a second POST /conversations in a Super project (super_single_thread)', async () => {
    const second = await post('/conversations', { projectId: superProjectId, title: 'Overseer 2' });
    expect(second.status).toBe(409);
    expect(second.body?.error).toBe('super_single_thread');

    const regular = await post('/conversations', { projectId: regularProjectId, title: 'plain 2', templateName: 'team' });
    expect(regular.status).toBe(200);
    expect(regular.body?.conversation?.templateName).toBe('team');
  });

  it('409s fork, duplicate into, and /btw fork in a Super project (super_single_thread)', async () => {
    const db = getDb();
    const sess = createSession(db, { id: 'sess-1', conversationId: superConvId });
    const ev = appendEvent(db, {
      sessionId: sess.id,
      type: 'prompt',
      sender: 'user',
      payload: { type: 'prompt', text: 'hi' },
      ts: Date.now(),
    });

    const forked = await post(`/conversations/${superConvId}/fork`, { eventId: ev.id });
    expect(forked.status).toBe(409);
    expect(forked.body?.error).toBe('super_single_thread');

    const dupSelf = await post(`/conversations/${superConvId}/duplicate`, {});
    expect(dupSelf.status).toBe(409);
    expect(dupSelf.body?.error).toBe('super_single_thread');

    const dupInto = await post(`/conversations/${regularConvId}/duplicate`, { projectId: superProjectId });
    expect(dupInto.status).toBe(409);
    expect(dupInto.body?.error).toBe('super_single_thread');

    const btw = insertBtw(db, { parentConvId: superConvId, question: 'q?', agentId: 'claude-code' });
    completeBtw(db, btw.id, { answer: 'answer' });
    const btwFork = await post(`/conversations/${superConvId}/btw/${btw.id}/fork`, {});
    expect(btwFork.status).toBe(409);
    expect(btwFork.body?.error).toBe('super_single_thread');
  });

  it('409s DELETE and PATCH archived:true on a Super inbox (super_inbox)', async () => {
    const deleted = await del(`/conversations/${superConvId}`);
    expect(deleted.status).toBe(409);
    expect(deleted.body?.error).toBe('super_inbox');
    expect(getConversation(getDb(), superConvId)).toBeTruthy();

    const archived = await patch(superConvId, { archived: true });
    expect(archived.status).toBe(409);
    expect(archived.body?.error).toBe('super_inbox');
    expect(getConversation(getDb(), superConvId)?.archived).toBeFalsy();
  });
});
