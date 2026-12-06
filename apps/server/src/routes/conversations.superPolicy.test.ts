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
import { ensureDefaultSuper } from '../repositories/super.js';
import { saveTemplate } from '../repositories/settings.js';
import { saveCapabilityProfile } from '../repositories/capabilityProfiles.js';
import { registerConversationMutationRoutes, superCreatePolicyLocked } from './conversations.js';

let server: Server;
let base: string;
let dataDir: string;
let superConvId: string;
let regularConvId: string;

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'tierwyn-super-policy-'));
  const db = openDb(':memory:');
  runMigrations(db, migrations);
  seedDefaultSettings(db);
  setDb(db);
  saveTemplate(db, { name: 'team', roles: [] });
  saveCapabilityProfile(db, { id: 'minimal', label: 'Minimal', plugins: [], usage: false });
  const superAgent = ensureDefaultSuper(db, dataDir);
  superConvId = createConversation(db, { projectId: superAgent.projectId, title: 'Overseer' }).id;
  const regular = createProject(db, { name: 'App', rootPath: '/tmp/app' });
  regularConvId = createConversation(db, { projectId: regular.id, title: 'plain' }).id;
  const app = express();
  app.use(express.json());
  app.post('/conversations', (req, res) => {
    const { projectId, title, templateName, capabilityProfile } = req.body as {
      projectId?: string; title?: string; templateName?: string; capabilityProfile?: string;
    };
    if (!projectId || !title) { res.status(400).json({ error: 'projectId and title required' }); return; }
    if (superCreatePolicyLocked(db, projectId, { templateName, capabilityProfile })) {
      res.status(409).json({ error: 'super_policy_locked' });
      return;
    }
    res.json({ conversation: createConversation(db, { projectId, title, templateName, capabilityProfile }) });
  });
  registerConversationMutationRoutes(app, getDb);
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

async function post(body: unknown) {
  const res = await fetch(`${base}/conversations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => null) as { error?: string; conversation?: { id: string; title?: string; templateName?: string; capabilityProfile?: string } } | null };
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

  it('409s a move into or out of the Super project', async () => {
    const superProjectId = getConversation(getDb(), superConvId)!.projectId;
    const regularProjectId = getConversation(getDb(), regularConvId)!.projectId;

    const into = await patch(regularConvId, { projectId: superProjectId });
    expect(into.status).toBe(409);
    expect(into.body?.error).toBe('Super conversations cannot be moved');
    expect(getConversation(getDb(), regularConvId)?.projectId).toBe(regularProjectId);

    const out = await patch(superConvId, { projectId: regularProjectId });
    expect(out.status).toBe(409);
    expect(out.body?.error).toBe('Super conversations cannot be moved');
    expect(getConversation(getDb(), superConvId)?.projectId).toBe(superProjectId);
  });

  it('409s templateName and capabilityProfile on Super create, but title-only still works', async () => {
    const superProjectId = getConversation(getDb(), superConvId)!.projectId;
    const regularProjectId = getConversation(getDb(), regularConvId)!.projectId;

    const templated = await post({ projectId: superProjectId, title: 'Overseer 2', templateName: 'team' });
    expect(templated.status).toBe(409);
    expect(templated.body?.error).toBe('super_policy_locked');

    const cap = await post({ projectId: superProjectId, title: 'Overseer 3', capabilityProfile: 'minimal' });
    expect(cap.status).toBe(409);
    expect(cap.body?.error).toBe('super_policy_locked');

    const bare = await post({ projectId: superProjectId, title: 'Overseer 4' });
    expect(bare.status).toBe(200);
    expect(bare.body?.conversation?.title).toBe('Overseer 4');
    expect(getConversation(getDb(), bare.body!.conversation!.id)?.templateName).toBeUndefined();
    expect(getConversation(getDb(), bare.body!.conversation!.id)?.capabilityProfile).toBeUndefined();

    const regular = await post({ projectId: regularProjectId, title: 'plain 2', templateName: 'team' });
    expect(regular.status).toBe(200);
    expect(regular.body?.conversation?.templateName).toBe('team');
  });
});
