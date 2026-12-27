import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { runMigrations } from '../db/migrate.js';
import { migrations } from '../db/migrations/index.js';
import { seedDefaultSettings } from '../db/seed.js';
import { createProject } from '../repositories/projects.js';
import { createConversation, getConversation, listConversations } from '../repositories/conversations.js';
import { ensureDefaultSuper, getSuperByProjectId, updateSuper, upsertGrant, deleteGrant, listGrants } from '../repositories/super.js';
import { createCard, getRequest, transitionRequest } from '../repositories/superRequests.js';
import type { SpawnMarker, WorkRequestDraft } from '@tierwyn/shared';
import { buildWorkPrompt, dispatchWorkRequest, type SuperDispatchDeps } from './dispatch.js';

const PROFILE_ID = 'claude-code:sonnet';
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

describe('buildWorkPrompt', () => {
  it('drops hidden characters from the quote', () => {
    const text = buildWorkPrompt({
      intentQuote: 'fix\u200B it\u{E0041}', goal: 'g', notes: '', doneWhen: '', pointers: [], attempt: 1,
    } as never, 'Ops');
    expect(text).toContain('Operator\'s words: "fix it"');
  });

  it('omits the quote line when the quote is empty', () => {
    const text = buildWorkPrompt({
      id: 'r', superId: 's', cardId: 'c', requestingConversationId: 'q',
      origin: 'super_proposed', status: 'open', operatorSteppedIn: false,
      resultSummary: null, createdAt: 1, decidedAt: 1, dispatchedAt: null, settledAt: null, notifiedAt: null,
      projectId: 'p', mode: 'new', goal: 'triage', intentQuote: '', pointers: [],
      profileId: PROFILE_ID, delegation: false, rationale: '',
    }, 'Ops');
    expect(text).toContain('Requested by Ops (approved by the operator).');
    expect(text).toContain('Goal: triage');
    expect(text).not.toContain("Operator's words:");
    expect(text).not.toContain('Pointers:');
  });
});

describe('buildWorkPrompt approval wording', () => {
  const req = { intentQuote: 'q', goal: 'g', notes: 'n', doneWhen: '', pointers: [], attempt: 1 } as never;

  it('does not claim an operator approval on an auto-approved card', () => {
    const text = buildWorkPrompt(req, 'Ops', '', undefined, true);
    expect(text).toContain('Requested by Ops (approved automatically under a setting the operator turned on).');
    expect(text).toContain('the operator did not review them');
    expect(text).not.toContain('approved by the operator');
  });

  it('keeps the wording for operator-approved cards', () => {
    const text = buildWorkPrompt(req, 'Ops');
    expect(text).toContain('Notes drafted by the Coordinator and approved by the operator:');
  });
});

describe('dispatchWorkRequest', () => {
  let db: Database.Database;
  let dataDir: string;
  let superId: string;
  let projectA: string;
  let prompts: Array<Record<string, unknown>>;
  let live: Set<string>;
  let pendingSteer: Set<string>;
  let markers: Array<{ conversationId: string; marker: SpawnMarker }>;
  let requestingId: string;
  let deps: SuperDispatchDeps;

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    runMigrations(db, migrations);
    seedDefaultSettings(db);
    dataDir = mkdtempSync(join(tmpdir(), 'tierwyn-dispatch-'));
    const superAgent = ensureDefaultSuper(db, dataDir);
    superId = superAgent.id;
    updateSuper(db, superId, { enabled: true, profileId: PROFILE_ID });
    projectA = createProject(db, { name: 'Alpha', rootPath: '/tmp/a' }).id;
    upsertGrant(db, superId, projectA, 'request');
    requestingId = createConversation(db, { projectId: superAgent.projectId, title: 'Super chat' }).id;
    prompts = [];
    live = new Set();
    pendingSteer = new Set();
    markers = [];
    deps = {
      sessionManager: {
        handlePrompt: vi.fn(async (input) => {
          prompts.push(input as unknown as Record<string, unknown>);
          return 'sess';
        }),
        inFlightSessionForConversation: (id) => (live.has(id) ? { id: 'live' } : undefined) as never,
        hasPendingSteerWork: (id) => pendingSteer.has(id),
        recordSpawnMarker: (conversationId, marker) => { markers.push({ conversationId, marker }); },
      },
      catalogue: {
        getProfile: (id) => id === PROFILE_ID
          ? { agentType: 'claude-code', model: 'sonnet', label: 'Claude Code · Sonnet' } as never
          : undefined,
      },
      poke: vi.fn(),
      noteActivity: vi.fn(),
    };
  });

  afterEach(() => {
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  function openRequest(over: Partial<WorkRequestDraft> = {}) {
    const card = createCard(db, {
      superId,
      conversationId: requestingId,
      origin: 'operator_asked',
      ttlMs: 86_400_000,
      drafts: [draft({ projectId: projectA, ...over })],
    });
    const id = card.requests[0]!.id;
    transitionRequest(db, id, ['proposed'], 'open', { decidedAt: NOW });
    return id;
  }

  it('a new request creates a root conversation and stamps superRequest', async () => {
    const id = openRequest({ delegation: false, templateName: 'alpha-roster' });
    const result = await dispatchWorkRequest(db, deps, id, NOW);
    expect(result).toBe('dispatched');
    expect(prompts).toHaveLength(1);
    const input = prompts[0]!;
    expect(input.superRequest).toEqual(expect.objectContaining({ workRequestId: id, superId }));
    const conv = getConversation(db, input.conversationId as string)!;
    expect(conv.parentConversationId).toBeUndefined();
    expect(conv.templateName).toBeUndefined();
    expect(conv.title.startsWith('Coordinator: ')).toBe(true);
    expect(getSuperByProjectId(db, conv.projectId)).toBeUndefined();
    expect(getRequest(db, id)?.dispatchedAt).toBe(NOW);
    expect(getRequest(db, id)?.targetConversationId).toBe(conv.id);
  });

  it('existing with the target live is queued and dispatched_at stays null', async () => {
    const target = createConversation(db, { projectId: projectA, title: 'live' });
    live.add(target.id);
    const id = openRequest({ mode: 'existing', targetConversationId: target.id });
    expect(await dispatchWorkRequest(db, deps, id, NOW)).toBe('queued');
    expect(prompts).toHaveLength(0);
    expect(getRequest(db, id)?.dispatchedAt).toBeNull();
  });

  it('existing with the target idle is dispatched', async () => {
    const target = createConversation(db, { projectId: projectA, title: 'idle' });
    const id = openRequest({ mode: 'existing', targetConversationId: target.id });
    expect(await dispatchWorkRequest(db, deps, id, NOW)).toBe('dispatched');
    expect(prompts[0]!.conversationId).toBe(target.id);
    expect(prompts[0]!.profileId).toBe(PROFILE_ID);
    expect(getRequest(db, id)?.dispatchedAt).toBe(NOW);
  });

  it('does not prompt a chat that was moved to another project', async () => {
    const other = createProject(db, { name: 'Other', rootPath: '/tmp/o' }).id;
    const target = createConversation(db, { projectId: other, title: 'moved' });
    const id = openRequest({ mode: 'existing', targetConversationId: target.id });
    await dispatchWorkRequest(db, deps, id, NOW);
    expect(prompts).toHaveLength(0);
    expect(getRequest(db, id)?.resultSummary).toContain('another project');
  });

  it('kill switch on is skipped', async () => {
    updateSuper(db, superId, { settings: { killSwitch: true } });
    const id = openRequest();
    expect(await dispatchWorkRequest(db, deps, id, NOW)).toBe('skipped');
    expect(prompts).toHaveLength(0);
    expect(getRequest(db, id)?.dispatchedAt).toBeNull();
    expect(getRequest(db, id)?.status).toBe('open');
  });

  it('existing dispatch after the grant is revoked settles and does not prompt', async () => {
    const target = createConversation(db, { projectId: projectA, title: 'idle' });
    const id = openRequest({ mode: 'existing', targetConversationId: target.id });
    const grant = listGrants(db, superId)[0]!;
    deleteGrant(db, superId, grant.id);
    expect(await dispatchWorkRequest(db, deps, id, NOW)).toBe('skipped');
    expect(prompts).toHaveLength(0);
    const row = getRequest(db, id)!;
    expect(row.status).toBe('settled');
    expect(row.resultSummary).toMatch(/not_granted|grant/i);
  });

  it('a handlePrompt throw settles with dispatch failed:', async () => {
    deps.sessionManager.handlePrompt = vi.fn(async () => { throw new Error('boom'); });
    const id = openRequest();
    expect(await dispatchWorkRequest(db, deps, id, NOW)).toBe('skipped');
    const row = getRequest(db, id)!;
    expect(row.status).toBe('settled');
    expect(row.resultSummary).toMatch(/^dispatch failed: boom/);
    expect(markers).toEqual([
      expect.objectContaining({
        conversationId: requestingId,
        marker: expect.objectContaining({
          kind: 'stalled',
          text: '⚠ work request could not start: boom',
        }),
      }),
    ]);
  });

  it('a new dispatch records a spawned approve marker on the Super chat and does not prompt Super', async () => {
    const id = openRequest();
    expect(await dispatchWorkRequest(db, deps, id, NOW)).toBe('dispatched');
    const targetId = getRequest(db, id)!.targetConversationId!;
    expect(prompts).toHaveLength(1);
    expect(prompts[0]!.conversationId).toBe(targetId);
    expect(prompts[0]!.source).toBeUndefined();
    expect(markers).toHaveLength(1);
    expect(markers[0]!.conversationId).toBe(requestingId);
    expect(markers[0]!.marker.kind).toBe('spawned');
    expect(markers[0]!.marker.childConversationId).toBe(targetId);
    expect(markers[0]!.marker.role).toBe('work request');
    expect(markers[0]!.marker.text).toMatch(/^⇪ approved → started "/);
    expect(markers[0]!.marker.text).toContain('Claude Code · Sonnet');
  });

  it('an existing dispatch records a prompted approve marker', async () => {
    const target = createConversation(db, { projectId: projectA, title: 'idle work' });
    const id = openRequest({ mode: 'existing', targetConversationId: target.id });
    expect(await dispatchWorkRequest(db, deps, id, NOW)).toBe('dispatched');
    expect(markers).toHaveLength(1);
    expect(markers[0]!.marker.kind).toBe('spawned');
    expect(markers[0]!.marker.childConversationId).toBe(target.id);
    expect(markers[0]!.marker.childTitle).toBe('idle work');
    expect(markers[0]!.marker.text).toBe('⇪ approved → prompted "idle work" with Claude Code · Sonnet');
  });

  it('queued existing dispatch records no marker until it actually starts', async () => {
    const target = createConversation(db, { projectId: projectA, title: 'live' });
    live.add(target.id);
    const id = openRequest({ mode: 'existing', targetConversationId: target.id });
    expect(await dispatchWorkRequest(db, deps, id, NOW)).toBe('queued');
    expect(markers).toHaveLength(0);
  });

  it('unknown profile settles with dispatch failed: and a stalled marker on Super', async () => {
    const id = openRequest({ profileId: 'no-such:profile' });
    expect(await dispatchWorkRequest(db, deps, id, NOW)).toBe('skipped');
    const row = getRequest(db, id)!;
    expect(row.status).toBe('settled');
    expect(row.resultSummary).toMatch(/^dispatch failed: unknown profile:/);
    expect(markers).toEqual([
      expect.objectContaining({
        conversationId: requestingId,
        marker: expect.objectContaining({
          kind: 'stalled',
          text: expect.stringMatching(/^⚠ work request could not start: unknown profile:/),
        }),
      }),
    ]);
  });

  it('overlapping dispatches of the same open request start only one conversation', async () => {
    const id = openRequest();
    const [a, b] = await Promise.all([
      dispatchWorkRequest(db, deps, id, NOW),
      dispatchWorkRequest(db, deps, id, NOW + 1),
    ]);
    expect([a, b].sort()).toEqual(['dispatched', 'skipped']);
    expect(prompts).toHaveLength(1);
    const convs = listConversations(db, projectA);
    expect(convs).toHaveLength(1);
    const row = getRequest(db, id)!;
    expect(row.status).toBe('open');
    expect(row.dispatchedAt).toBe(NOW);
    expect(row.targetConversationId).toBe(convs[0]!.id);
    expect(markers.filter((m) => m.marker.kind === 'spawned')).toHaveLength(1);
    expect(markers.filter((m) => m.marker.kind === 'stalled')).toHaveLength(0);
  });

  it('does not record a dispatch-failure card when open→settled loses the race', async () => {
    const id = openRequest();
    deps.sessionManager.handlePrompt = vi.fn(async () => {
      transitionRequest(db, id, ['open'], 'settled', {
        settledAt: NOW,
        resultSummary: 'settled by other path',
      });
      throw new Error('boom');
    });
    expect(await dispatchWorkRequest(db, deps, id, NOW)).toBe('skipped');
    expect(getRequest(db, id)?.resultSummary).toBe('settled by other path');
    expect(markers).toEqual([]);
  });
});
