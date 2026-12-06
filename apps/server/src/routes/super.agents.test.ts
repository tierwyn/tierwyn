import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import express from 'express';
import type { Server } from 'http';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import type { ServerFrame, SuperAgentDto, SuperAgentListItem, SuperGlobalSettings, WorkRequestDraft } from '@tierwyn/shared';
import { runMigrations } from '../db/migrate.js';
import { migrations } from '../db/migrations/index.js';
import { seedCatalogue, seedDefaultSettings, enableAllAgents } from '../db/seed.js';
import { catalogue } from '../catalogue.js';
import { createProject } from '../repositories/projects.js';
import { createSession } from '../repositories/sessions.js';
import { appendEvent } from '../repositories/events.js';
import {
  ensureDefaultSuper,
  getSuper,
  listSupers,
  superClaudeDir,
  superWorkspaceDir,
  updateSuper,
  upsertGrant,
} from '../repositories/super.js';
import { createCard, transitionRequest } from '../repositories/superRequests.js';
import { registerSuperRoutes } from './super.js';
import * as launch from '../super/launch.js';

const CLAUDE_PROFILE = 'claude-code:sonnet-4.6';
const NOW = Date.now();

function draft(projectId: string): WorkRequestDraft {
  return {
    projectId,
    mode: 'new',
    goal: 'run checks',
    intentQuote: 'run checks',
    pointers: [],
    profileId: CLAUDE_PROFILE,
    delegation: false,
    rationale: 'asked',
  };
}

describe('/super/agents CRUD and delete-archive', () => {
  let db: Database.Database;
  let dataDir: string;
  let server: Server;
  let base: string;
  let frames: ServerFrame[];
  let archiveShouldFail: boolean;
  let inFlightConvIds: Set<string>;
  let nativeCleanupCalls: Array<{ agentId: string; nativeSessionId: string; projectId: string }>;

  beforeEach(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'tierwyn-super-agents-'));
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    runMigrations(db, migrations);
    seedCatalogue(db);
    enableAllAgents(db);
    seedDefaultSettings(db);
    catalogue.load(db);
    frames = [];
    archiveShouldFail = false;
    inFlightConvIds = new Set();
    nativeCleanupCalls = [];
    vi.spyOn(launch, 'superSandboxReady').mockReturnValue({ ok: true });

    const app = express();
    app.use(express.json());
    registerSuperRoutes(app, {
      getDb: () => db,
      dataDir,
      catalogue,
      broadcastAll: (f) => frames.push(f),
      sessionManager: {
        inFlightSessionForConversation: (cid) => (inFlightConvIds.has(cid) ? { id: `live-${cid}` } as never : undefined),
        stopSession: vi.fn(async () => ({ stopped: true })),
        reapParkedSessions: vi.fn(async () => 0),
      },
      archiveConversation: async (d, dir, id) => {
        if (archiveShouldFail) return false;
        const { archiveConversation } = await import('../repositories/retention.js');
        return archiveConversation(d, dir, id);
      },
      onNativeSessions: (list) => {
        nativeCleanupCalls.push(...list);
      },
    });
    await new Promise<void>((r) => { server = app.listen(0, () => r()); });
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await new Promise<void>((r) => server.close(() => r()));
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  async function req(method: string, path: string, body?: unknown) {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json().catch(() => null) as Record<string, unknown> | null };
  }

  it('POST creates disabled Super with inbox, GET lists grantCount/needsYou/live, PATCH updates, duplicate name 409s', async () => {
    const c1 = await req('POST', '/super/agents', { name: 'Alpha', profileId: CLAUDE_PROFILE });
    expect(c1.status).toBe(201);
    const alpha = c1.body!.super as SuperAgentDto;
    expect(alpha.enabled).toBe(false);
    expect(alpha.conversationId).toBeTruthy();
    expect(frames.some((f) => f.type === 'conversations_changed')).toBe(true);
    expect(frames.some((f) => f.type === 'super_updated' && f.superId === alpha.id)).toBe(true);

    // Duplicate name (case-insensitive) -> 409
    const dup = await req('POST', '/super/agents', { name: 'alpha', profileId: CLAUDE_PROFILE });
    expect(dup.status).toBe(409);
    expect(dup.body?.code).toBe('duplicate_name');

    // Non-Claude profile -> 400
    const badProf = await req('POST', '/super/agents', { name: 'Bad', profileId: 'codex:gpt-5' });
    expect(badProf.status).toBe(400);

    // Grant + live session reflected in GET /super/agents
    const proj = createProject(db, { name: 'App', rootPath: '/tmp/app' });
    upsertGrant(db, alpha.id, proj.id, 'request');
    inFlightConvIds.add(alpha.conversationId!);

    const list = await req('GET', '/super/agents');
    expect(list.status).toBe(200);
    const agents = list.body!.agents as SuperAgentListItem[];
    expect(agents).toHaveLength(1);
    expect(agents[0]!.grantCount).toBe(1);
    expect(agents[0]!.live).toBe(true);
    expect((list.body!.global as SuperGlobalSettings).killSwitch).toBe(false);

    // PATCH enables and renames
    const patched = await req('PATCH', `/super/agents/${alpha.id}`, { name: 'Alpha One', enabled: true });
    expect(patched.status).toBe(200);
    expect((patched.body!.super as SuperAgentDto).name).toBe('Alpha One');
    expect((patched.body!.super as SuperAgentDto).enabled).toBe(true);
  });

  it('rejects cross-Super card/request access with 404', async () => {
    const a = (await req('POST', '/super/agents', { name: 'Alpha', profileId: CLAUDE_PROFILE })).body!.super as SuperAgentDto;
    const b = (await req('POST', '/super/agents', { name: 'Beta', profileId: CLAUDE_PROFILE })).body!.super as SuperAgentDto;
    const proj = createProject(db, { name: 'App', rootPath: '/tmp/app' });
    const card = createCard(db, {
      superId: a.id,
      conversationId: a.conversationId!,
      origin: 'operator_asked',
      ttlMs: 60_000,
      now: NOW,
      drafts: [draft(proj.id)],
    });

    const wrongReject = await req('POST', `/super/cards/${card.id}/reject?superId=${b.id}`);
    expect(wrongReject.status).toBe(404);
    const wrongEdit = await req('PATCH', `/super/work-requests/${card.requests[0]!.id}?superId=${b.id}`, { goal: 'hijack' });
    expect(wrongEdit.status).toBe(404);

    // Correct owner succeeds
    const rightReject = await req('POST', `/super/cards/${card.id}/reject?superId=${a.id}`);
    expect(rightReject.status).toBe(200);
  });

  it('DELETE guards open work (409 unless ?force=1), archives inbox to data/archive/, removes workspace, and does not recreate on boot', async () => {
    const a = (await req('POST', '/super/agents', { name: 'Alpha', profileId: CLAUDE_PROFILE })).body!.super as SuperAgentDto;
    updateSuper(db, a.id, { enabled: true });
    const proj = createProject(db, { name: 'App', rootPath: '/tmp/app' });
    const sess = createSession(db, {
      id: 'sess-arch',
      conversationId: a.conversationId!,
      agentId: 'claude-code',
    });
    db.prepare('UPDATE sessions SET native_session_id = ? WHERE id = ?').run('nat-1', sess.id);
    appendEvent(db, { sessionId: sess.id, type: 'prompt', sender: 'user', payload: { type: 'prompt', text: 'hello archive' }, ts: NOW });

    // Put a file in workspace and dummy claude dir to confirm cleanup
    writeFileSync(join(superWorkspaceDir(dataDir, a.id), 'STATE.md'), 'state');
    mkdirSync(superClaudeDir(dataDir, a.id), { recursive: true });
    writeFileSync(join(superClaudeDir(dataDir, a.id), 'dummy'), 'x');

    // Create an open work request
    const card = createCard(db, {
      superId: a.id,
      conversationId: a.conversationId!,
      origin: 'operator_asked',
      ttlMs: 60_000,
      now: NOW,
      drafts: [draft(proj.id)],
    });
    transitionRequest(db, card.requests[0]!.id, ['proposed'], 'open', { decidedAt: NOW });

    const blocked = await req('DELETE', `/super/agents/${a.id}`);
    expect(blocked.status).toBe(409);
    expect(blocked.body?.code).toBe('super_has_open_work');
    expect(blocked.body?.count).toBe(1);
    expect(getSuper(db, a.id)).toBeTruthy();

    frames = [];
    const forced = await req('DELETE', `/super/agents/${a.id}?force=1`);
    expect(forced.status).toBe(200);
    expect(getSuper(db, a.id)).toBeUndefined();
    expect(existsSync(join(dataDir, 'archive', `${a.conversationId!}.jsonl`))).toBe(true);
    expect(existsSync(superWorkspaceDir(dataDir, a.id))).toBe(false);
    expect(existsSync(superClaudeDir(dataDir, a.id))).toBe(false);
    expect(nativeCleanupCalls).toEqual([{ agentId: 'claude-code', nativeSessionId: 'nat-1', projectId: a.projectId }]);
    expect(frames.some((f) => f.type === 'super_updated' && f.superId === a.id && f.deleted === true)).toBe(true);

    // Boot ensureDefaultSuper must NOT recreate the deleted last Super
    expect(ensureDefaultSuper(db, dataDir)).toBeUndefined();
    expect(listSupers(db)).toHaveLength(0);
  });

  it('DELETE aborts with 500 archive_failed and leaves the Super disabled but intact when archiving fails', async () => {
    const a = (await req('POST', '/super/agents', { name: 'Alpha', profileId: CLAUDE_PROFILE })).body!.super as SuperAgentDto;
    updateSuper(db, a.id, { enabled: true });
    archiveShouldFail = true;

    const failed = await req('DELETE', `/super/agents/${a.id}`);
    expect(failed.status).toBe(500);
    expect(failed.body?.code).toBe('archive_failed');

    const stillThere = getSuper(db, a.id);
    expect(stillThere).toBeTruthy();
    expect(stillThere!.enabled).toBe(false);
    expect(existsSync(superWorkspaceDir(dataDir, a.id))).toBe(true);
  });

  it('POST /settings/super/global rejects allowOtherAgents: true with 400 not_available', async () => {
    const res = await req('POST', '/settings/super/global', { allowOtherAgents: true });
    expect(res.status).toBe(400);
    expect(res.body?.code).toBe('not_available');
  });
});
