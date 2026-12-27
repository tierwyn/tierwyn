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
  listGrants,
  listSupers,
  superHomeDir,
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
    expect(agents[0]).toMatchObject({ readCount: 1, delegateCount: 1 });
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

    // Put a file in workspace, dummy home, and legacy super-claude dir to confirm cleanup
    writeFileSync(join(superWorkspaceDir(dataDir, a.id), 'STATE.md'), 'state');
    mkdirSync(superHomeDir(dataDir, a.id), { recursive: true });
    writeFileSync(join(superHomeDir(dataDir, a.id), 'dummy'), 'x');
    const legacyClaudeDir = join(dataDir, 'super-claude', a.id);
    mkdirSync(legacyClaudeDir, { recursive: true });
    writeFileSync(join(legacyClaudeDir, 'old'), 'y');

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
    expect(existsSync(superHomeDir(dataDir, a.id))).toBe(false);
    expect(existsSync(legacyClaudeDir)).toBe(false);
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

  it('POST /settings/super/global allowOtherAgents:true without confirm → 400 confirm_required, global unchanged', async () => {
    const res = await req('POST', '/settings/super/global', { killSwitch: true, allowOtherAgents: true });
    expect(res.status).toBe(400);
    expect(res.body?.code).toBe('confirm_required');
    const get = await req('GET', '/settings/super/global');
    expect(get.status).toBe(200);
    expect(get.body?.global).toMatchObject({ killSwitch: false, allowOtherAgents: false, ackAt: null });
  });

  it('wrong-case confirm returns 400 confirm_required', async () => {
    const res = await req('POST', '/settings/super/global', {
      allowOtherAgents: true,
      confirm: 'Allow Other Coordinators',
    });
    expect(res.status).toBe(400);
    expect(res.body?.code).toBe('confirm_required');
  });

  it('confirm with surrounding whitespace turns allowOtherAgents on and sets ackAt; GET returns ackAt', async () => {
    const res = await req('POST', '/settings/super/global', {
      allowOtherAgents: true,
      confirm: '  allow other coordinators ',
    });
    expect(res.status).toBe(200);
    const g = res.body?.global as SuperGlobalSettings;
    expect(g.allowOtherAgents).toBe(true);
    expect(typeof g.ackAt).toBe('number');

    const get = await req('GET', '/settings/super/global');
    expect(get.status).toBe(200);
    expect((get.body?.global as SuperGlobalSettings).ackAt).toBe(g.ackAt);
  });

  it('POST /super/agents with codex profile: 400 when off, 201 when on; pi always 400', async () => {
    const codexProfile = catalogue.listAllProfiles().find((p) => p.agentType === 'codex')!;
    const otherProfile = catalogue.listAllProfiles().find((p) => p.agentType !== 'claude-code' && p.agentType !== 'codex')!;
    expect(codexProfile).toBeTruthy();
    expect(otherProfile).toBeTruthy();

    const offRes = await req('POST', '/super/agents', { name: 'CodexOff', profileId: codexProfile.id });
    expect(offRes.status).toBe(400);
    expect(offRes.body?.code).toBe('super_profile_required');

    await req('POST', '/settings/super/global', {
      allowOtherAgents: true,
      confirm: 'allow other coordinators',
    });

    const onRes = await req('POST', '/super/agents', { name: 'CodexOn', profileId: codexProfile.id });
    expect(onRes.status).toBe(201);
    expect((onRes.body!.super as SuperAgentDto).profileId).toBe(codexProfile.id);

    const piRes = await req('POST', '/super/agents', { name: 'OtherSuper', profileId: otherProfile.id });
    expect(piRes.status).toBe(400);
    expect(piRes.body?.code).toBe('super_profile_required');
  });

  it('PATCH profileId to codex with toggle off is rejected even when disabled', async () => {
    const codexProfile = catalogue.listAllProfiles().find((p) => p.agentType === 'codex')!;
    const created = (await req('POST', '/super/agents', { name: 'Alpha', profileId: CLAUDE_PROFILE })).body!.super as SuperAgentDto;
    expect(created.enabled).toBe(false);

    const patched = await req('PATCH', `/super/agents/${created.id}`, { profileId: codexProfile.id });
    expect(patched.status).toBe(400);
    expect(patched.body?.code).toBe('super_profile_required');
    expect(getSuper(db, created.id)?.profileId).toBe(CLAUDE_PROFILE);
  });

  it('turn-off reaper disables + reaps codex Supers, keeps grants, leaves Claude Supers enabled', async () => {
    const codexProfile = catalogue.listAllProfiles().find((p) => p.agentType === 'codex')!;
    await req('POST', '/settings/super/global', {
      allowOtherAgents: true,
      confirm: 'allow other coordinators',
    });

    const claudeSuper = (await req('POST', '/super/agents', { name: 'ClaudeS', profileId: CLAUDE_PROFILE })).body!.super as SuperAgentDto;
    const codexSuper = (await req('POST', '/super/agents', { name: 'CodexS', profileId: codexProfile.id })).body!.super as SuperAgentDto;
    const proj = createProject(db, { name: 'App', rootPath: '/tmp/app' });
    upsertGrant(db, codexSuper.id, proj.id, 'request');

    expect((await req('PATCH', `/super/agents/${claudeSuper.id}`, { enabled: true })).status).toBe(200);
    expect((await req('PATCH', `/super/agents/${codexSuper.id}`, { enabled: true })).status).toBe(200);
    inFlightConvIds.add(codexSuper.conversationId!);
    frames = [];

    const off = await req('POST', '/settings/super/global', { allowOtherAgents: false });
    expect(off.status).toBe(200);
    expect((off.body!.global as SuperGlobalSettings).allowOtherAgents).toBe(false);
    expect((off.body!.global as SuperGlobalSettings).ackAt).toBeNull();
    expect(off.body!.disabledIds).toEqual([codexSuper.id]);

    expect(getSuper(db, codexSuper.id)?.enabled).toBe(false);
    expect(listGrants(db, codexSuper.id)).toHaveLength(1);
    expect(getSuper(db, claudeSuper.id)?.enabled).toBe(true);
    expect(frames.some((f) => f.type === 'super_updated' && f.superId === codexSuper.id)).toBe(true);

    // Re-enabling codex Super fails until toggle is back on
    const reEnable = await req('PATCH', `/super/agents/${codexSuper.id}`, { enabled: true });
    expect(reEnable.status).toBe(400);
    expect(reEnable.body?.code).toBe('super_profile_required');
  });
});
