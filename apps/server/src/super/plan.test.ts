import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import express from 'express';
import { mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { runMigrations } from '../db/migrate.js';
import { migrations } from '../db/migrations/index.js';
import { seedCatalogue, seedDefaultSettings, enableAllAgents } from '../db/seed.js';
import { catalogue } from '../catalogue.js';
import { createProject } from '../repositories/projects.js';
import { createConversation } from '../repositories/conversations.js';
import { ensureDefaultSuper, updateSuper, upsertGrant } from '../repositories/super.js';
import { createCard, getCard, getRequest, transitionRequest } from '../repositories/superRequests.js';
import {
  pauseAllPlans,
  recordReport,
  resumePlan,
  settleStep,
  stepVerdict,
  stopPlan,
  type ReleaseCheck,
} from './plan.js';
import { SuperSettlementTracker, SETTLE_DEBOUNCE_MS } from './settlement.js';
import { hasHiddenText, stripHiddenText } from './validate.js';
import { setSuperEnabled, setSuperGlobalKillSwitch } from './lifecycle.js';
import { createSession } from '../repositories/sessions.js';
import { appendEvent } from '../repositories/events.js';
import { registerWorkOutcomeRoute } from '../routes/workOutcome.js';
import { issueSpawnToken } from '../spawn/tokens.js';
import { stepReport, type WorkRequestDraft } from '@tierwyn/shared';

const PROFILE_ID = 'claude-code:sonnet-4.6';
const ok: ReleaseCheck = () => null;

let db: Database.Database;
let dataDir: string;
let superId: string;
let cardId: string;
let ids: string[];
let chat: string;

beforeEach(() => {
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db, migrations);
  seedDefaultSettings(db);
  seedCatalogue(db);
  enableAllAgents(db);
  catalogue.load(db);
  dataDir = mkdtempSync(join(tmpdir(), 'tierwyn-plan-'));
  const superAgent = ensureDefaultSuper(db, dataDir);
  superId = superAgent.id;
  updateSuper(db, superId, { enabled: true, profileId: PROFILE_ID });
  const projectId = createProject(db, { name: 'Alpha', rootPath: '/tmp/a' }).id;
  upsertGrant(db, superId, projectId, 'request');
  chat = createConversation(db, { projectId, title: 'step chat' }).id;
  const draft = (goal: string, over: Partial<WorkRequestDraft> = {}): WorkRequestDraft => ({
    projectId, mode: 'new', goal, intentQuote: goal, pointers: [], profileId: PROFILE_ID,
    delegation: false, rationale: 'asked', doneWhen: 'it works', ...over,
  });
  const card = createCard(db, {
    superId, conversationId: superAgent.conversationId!, origin: 'operator_asked', ttlMs: 86_400_000,
    ordered: true, drafts: [draft('one'), draft('two'), draft('three', { pauseAfter: true })],
  });
  cardId = card.id;
  ids = card.requests.map((r) => r.id);
  // What approval does.
  db.prepare(`UPDATE super_cards SET status = 'approved', plan_state = 'running' WHERE id = ?`).run(cardId);
  transitionRequest(db, ids[0]!, ['proposed'], 'open', { releasedAt: 1 });
  transitionRequest(db, ids[1]!, ['proposed'], 'waiting', {});
  transitionRequest(db, ids[2]!, ['proposed'], 'waiting', {});
});

afterEach(() => {
  db.close();
  rmSync(dataDir, { recursive: true, force: true });
});

const settle = (i: number, outcome: 'done' | 'blocked' | 'failed' | 'unconfirmed', check = ok) =>
  settleStep(db, ids[i]!, { outcome, by: 'agent', summary: 's', now: 2, check });
const card = () => getCard(db, cardId)!;
const resume = (action: 'continue' | 'retry', check = ok) =>
  resumePlan(db, cardId, { action, revision: card().revision, now: 3, check });

describe('stepVerdict: silence is never success', () => {
  const base = { prompted: true, lastTurnError: false, report: null, nudged: false, steppedIn: false };
  it('orders the checks', () => {
    expect(stepVerdict({ ...base, prompted: false, report: 'done' })).toBe('unconfirmed');
    expect(stepVerdict({ ...base, lastTurnError: true, report: 'done' })).toBe('failed');
    expect(stepVerdict({ ...base, report: 'done' })).toBe('done');
    expect(stepVerdict(base)).toBe('nudge');
    expect(stepVerdict({ ...base, nudged: true })).toBe('unconfirmed');
    expect(stepVerdict({ ...base, steppedIn: true })).toBe('unconfirmed');
  });
});

describe('hasHiddenText', () => {
  it.each([
    'a\uFE01b', 'a\uFE0F', 'x\u034Fy', '\u3164', '\uFFA0', '\u115F', '\u2800', '\u17B4', '\u180B',
    'a\uFFF9b', '\u{1D173}', '\u{13430}', 'a\u200Bb', '\u202Eabc', '\u{E0041}', 'a\rb', '😀\uFE0F\uFE0F',
  ])('rejects %j, and stripping clears it', (s) => {
    expect(hasHiddenText(s)).toBe(true);
    expect(hasHiddenText(stripHiddenText(s))).toBe(false);
  });
  it.each(['plain\n\ttext', 'café', '👨‍👩‍👧', '❤️', '🏳️‍🌈', '1️⃣', '한국어 ខ្មែរ'])(
    'allows %j', (s) => {
      expect(hasHiddenText(s)).toBe(false);
      expect(stripHiddenText(s)).toBe(s);
    });
});

describe('plan engine', () => {
  it('a step settling while paused invalidates the buttons already drawn', () => {
    pauseAllPlans(db, superId, 'kill_switch');
    const seen = card().revision;
    expect(settle(0, 'failed')).toEqual({ kind: 'none' });
    expect(card()).toMatchObject({ planState: 'paused', pauseReason: 'failed', revision: seen + 1 });
    expect(() => resumePlan(db, cardId, { action: 'continue', revision: seen, now: 3, check: ok })).toThrow();
    expect(getRequest(db, ids[1]!)!.status).toBe('waiting');
  });

  it('a done step releases exactly the next one', () => {
    expect(settle(0, 'done')).toEqual({ kind: 'released', requestId: ids[1] });
    expect(getRequest(db, ids[2]!)!.status).toBe('waiting');
    expect(settle(0, 'done')).toEqual({ kind: 'none' });
  });

  it('anything but done pauses, and nothing else starts', () => {
    expect(settle(0, 'blocked')).toEqual({ kind: 'paused', reason: 'blocked' });
    expect(getRequest(db, ids[1]!)!.status).toBe('waiting');
  });

  it('a failed release check pauses instead of starting', () => {
    expect(settle(0, 'done', () => 'quota')).toEqual({ kind: 'paused', reason: 'quota' });
    // Continuing while it still cannot start pauses it again.
    expect(resume('continue', () => 'quota')).toEqual({ kind: 'paused', reason: 'quota' });
    expect(card().planState).toBe('paused');
  });

  it('retry reopens the step; continue accepts it', () => {
    settle(0, 'failed');
    expect(resume('retry')).toEqual({ kind: 'released', requestId: ids[0] });
    expect(getRequest(db, ids[0]!)).toMatchObject({ status: 'open', attempt: 2, outcome: null });
    settle(0, 'unconfirmed');
    expect(resume('continue')).toEqual({ kind: 'released', requestId: ids[1] });
    expect(getRequest(db, ids[0]!)).toMatchObject({ outcome: 'done', outcomeBy: 'operator' });
  });

  it('rejects a stale revision', () => {
    settle(0, 'blocked');
    expect(() => resumePlan(db, cardId, { action: 'continue', revision: -1, now: 3, check: ok })).toThrow();
    expect(() => stopPlan(db, cardId, -1, 3)).toThrow();
  });

  it('pauseAfter does not pause after the last step', () => {
    settle(0, 'done');
    settle(1, 'done');
    expect(settle(2, 'done')).toEqual({ kind: 'finished' });
    expect(card().planState).toBe('done');
  });

  it('stop cancels unstarted steps only', () => {
    db.prepare('UPDATE super_work_requests SET dispatched_at = 1 WHERE id = ?').run(ids[0]);
    stopPlan(db, cardId, card().revision, 3);
    expect(card().requests.map((r) => r.status)).toEqual(['open', 'cancelled', 'cancelled']);
  });

  it('pauseAllPlans pauses running plans once', () => {
    expect(pauseAllPlans(db, superId, 'kill_switch')).toEqual([cardId]);
    expect(pauseAllPlans(db, superId, 'kill_switch')).toEqual([]);
  });

  it('disabling and the global kill switch announce the plans they pause', async () => {
    const announced: unknown[] = [];
    const deps = {
      sessionManager: { inFlightSessionForConversation: () => undefined, reapParkedSessions: async () => 0 } as never,
      broadcastAll: () => {},
      announcePlan: async (id: string, effect: unknown) => { announced.push([id, effect]); },
    };
    await setSuperEnabled(db, deps, superId, false);
    expect(announced).toEqual([[cardId, { kind: 'paused', reason: 'disabled' }]]);
    db.prepare(`UPDATE super_cards SET plan_state = 'running' WHERE id = ?`).run(cardId);
    await setSuperGlobalKillSwitch(db, deps, true);
    expect(announced.slice(1)).toEqual([[cardId, { kind: 'paused', reason: 'kill_switch' }]]);
  });

  it('only the step\'s own chat may report', () => {
    db.prepare('UPDATE super_work_requests SET target_conversation_id = ? WHERE id = ?').run(chat, ids[0]);
    const report = (conv: string) => recordReport(db, ids[0]!, conv, { outcome: 'done', summary: 'x', now: 2 });
    expect(report('someone-else')).toBe(false);
    expect(report(chat)).toBe(true);
    expect(recordReport(db, ids[1]!, chat, { outcome: 'done', summary: 'x', now: 2 })).toBe(false);
  });

  it('the report route needs the step chat\'s own live token and a valid body', async () => {
    db.prepare('UPDATE super_work_requests SET target_conversation_id = ? WHERE id = ?').run(chat, ids[0]);
    const app = express();
    app.use(express.json());
    registerWorkOutcomeRoute(app, { getDb: () => db });
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/agent/work-requests/${ids[0]}/outcome`;
    const post = async (token: string, body: unknown) => (await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    })).status;
    const done = { outcome: 'done', summary: 'x' };
    try {
      expect(await post('nope', done)).toBe(401);
      expect(await post(issueSpawnToken('other-chat', 's1'), done)).toBe(404);
      const own = issueSpawnToken(chat, 's2');
      expect(await post(own, { outcome: 'maybe', summary: 'x' })).toBe(400);
      expect(await post(own, { outcome: 'done', summary: '\u200B' })).toBe(400);
      expect(await post(own, { outcome: 'done', summary: 'shipped\u{E0041}\u202E 👨‍👩‍👧' })).toBe(200);
      expect(getRequest(db, ids[0]!)!).toMatchObject({ reportedOutcome: 'done', reportedSummary: 'shipped 👨‍👩‍👧' });
    } finally {
      await new Promise((r) => server.close(r));
    }
  });
});

describe('settlement tracker on a plan step', () => {
  let now: number;
  let usagePending: boolean;
  let prompts: Array<{ conversationId: string }>;

  const tracker = () => {
    const sessionManager = {
      handlePrompt: async (input: { conversationId: string }) => { prompts.push(input); return 'sess'; },
      inFlightSessionForConversation: () => undefined,
      hasPendingSteerWork: () => false,
      recordSpawnMarker: () => {},
      steerSession: async () => ({ accepted: true }),
      messageDescendant: () => 'dropped',
    } as never;
    return new SuperSettlementTracker({
      getDb: () => db,
      probe: { isLive: () => false, hasPendingSteerWork: () => false, usagePending: () => usagePending },
      dispatch: { sessionManager, catalogue, poke: () => {}, noteActivity: () => {} },
      deliver: { sessionManager, poke: () => {} },
      now: () => now,
    });
  };
  const step = () => getRequest(db, ids[0]!)!;
  const nudges = () => prompts.filter((p) => p.conversationId === chat).length;
  /** Two settled sightings, the debounce apart. */
  const look = async (t: SuperSettlementTracker) => {
    await t.reconcile();
    now += SETTLE_DEBOUNCE_MS;
    await t.reconcile();
  };

  beforeEach(() => {
    now = Date.now();
    usagePending = false;
    prompts = [];
    db.prepare('UPDATE super_work_requests SET target_conversation_id = ?, dispatched_at = ?, released_at = ? WHERE id = ?')
      .run(chat, now, now, ids[0]);
    createSession(db, { id: 'step-sess', conversationId: chat, agentId: 'claude-code', agentModelId: PROFILE_ID });
    appendEvent(db, { sessionId: 'step-sess', type: 'prompt', sender: 'user', payload: { text: 'go' } });
  });

  it('needs two sightings, reminds once even across a restart, then pauses', async () => {
    const t = tracker();
    await t.reconcile();
    expect(nudges()).toBe(0);
    now += SETTLE_DEBOUNCE_MS;
    await t.reconcile();
    expect(nudges()).toBe(1);
    expect(step().status).toBe('open');
    await look(tracker());
    expect(nudges()).toBe(1);
    expect(step().outcome).toBe('unconfirmed');
    expect(card().pauseReason).toBe('unconfirmed');
  });

  it('waits for usage-limit recovery', async () => {
    usagePending = true;
    await look(tracker());
    expect(nudges()).toBe(0);
    expect(step().status).toBe('open');
  });

  it('does not remind after the operator stepped in', async () => {
    db.prepare('UPDATE super_work_requests SET operator_stepped_in = 1 WHERE id = ?').run(ids[0]);
    await look(tracker());
    expect(nudges()).toBe(0);
    expect(step().outcome).toBe('unconfirmed');
  });

  it('does not remind after Stop', async () => {
    stopPlan(db, cardId, card().revision, now);
    await look(tracker());
    expect(nudges()).toBe(0);
    expect(step().outcome).toBe('unconfirmed');
    expect(card().planState).toBe('stopped');
  });

  it('a crash between claiming a step and prompting it pauses the plan, never runs it twice', async () => {
    db.prepare('UPDATE super_work_requests SET dispatched_at = ? WHERE id = ?').run(now + 1000, ids[0]);
    await look(tracker());
    expect(prompts).toHaveLength(0);
    expect(step().outcome).toBe('unconfirmed');
    expect(card()).toMatchObject({ planState: 'paused', pauseReason: 'unconfirmed' });
  });

  it('a report older than the last prompt is not passed on; one made after settling is', async () => {
    recordReport(db, ids[0]!, chat, { outcome: 'done', summary: 'old done', now: now - 5000 });
    db.prepare('UPDATE super_work_requests SET operator_stepped_in = 1 WHERE id = ?').run(ids[0]);
    await look(tracker());
    expect(step()).toMatchObject({ outcome: 'unconfirmed', resultSummary: '', reportedSummary: 'old done' });
    expect(stepReport(step())).toBe('');
    recordReport(db, ids[0]!, chat, { outcome: 'done', summary: 'really done', now: now + 1 });
    expect(stepReport(step())).toBe('really done');
  });

  it('two concurrent checks release the next step once', async () => {
    recordReport(db, ids[0]!, chat, { outcome: 'done', summary: 'x', now: Date.now() + 1000 });
    const [a, b] = [tracker(), tracker()];
    await Promise.all([a.reconcile(), b.reconcile()]);
    now += SETTLE_DEBOUNCE_MS;
    await Promise.all([a.reconcile(), b.reconcile()]);
    expect(getRequest(db, ids[1]!)!.status).toBe('open');
    expect(prompts).toHaveLength(1);
  });
});

describe('migration 012', () => {
  it('keeps legacy rows and numbers steps in creation order', () => {
    const old = new Database(':memory:');
    old.pragma('foreign_keys = ON');
    runMigrations(old, migrations.filter((m) => m.version < 12));
    seedDefaultSettings(old);
    const sup = ensureDefaultSuper(old, dataDir).id;
    for (const c of ['c1', 'c2']) {
      old.prepare(`INSERT INTO super_cards (id, super_id, conversation_id, origin, status, expires_at, created_at)
        VALUES (?, ?, 'conv', 'operator_asked', 'approved', 1, 1)`).run(c, sup);
    }
    for (const [id, c] of [['z', 'c1'], ['y', 'c2'], ['a', 'c1']]) {
      old.prepare(`INSERT INTO super_work_requests (id, super_id, requesting_conversation_id, card_id, project_id,
          mode, goal, origin, profile_id, status, created_at)
        VALUES (?, ?, 'conv', ?, 'p', 'new', ?, 'operator_asked', 'x', 'open', 1)`).run(id, sup, c, `goal ${id}`);
    }
    old.prepare(`INSERT INTO super_decisions (id, super_id, kind, ts) VALUES ('d', ?, 'approved', 1)`).run(sup);
    runMigrations(old, migrations);
    expect(old.prepare('SELECT id, card_id, goal, step_index FROM super_work_requests ORDER BY card_id, step_index').all())
      .toEqual([
        { id: 'z', card_id: 'c1', goal: 'goal z', step_index: 0 },
        { id: 'a', card_id: 'c1', goal: 'goal a', step_index: 1 },
        { id: 'y', card_id: 'c2', goal: 'goal y', step_index: 0 },
      ]);
    expect(old.prepare('SELECT ordered, plan_state FROM super_cards').all())
      .toEqual([{ ordered: 0, plan_state: null }, { ordered: 0, plan_state: null }]);
    expect(old.prepare('SELECT kind FROM super_decisions').all()).toEqual([{ kind: 'approved' }]);
    old.close();
  });
});
