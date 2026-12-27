import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import express from 'express';
import { mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { createServer, type Server } from 'node:http';
import Database from 'better-sqlite3';
import type { AgentProfile, NotificationInput, WorkRequestDraft } from '@tierwyn/shared';
import { runMigrations } from '../db/migrate.js';
import { migrations } from '../db/migrations/index.js';
import { seedDefaultSettings } from '../db/seed.js';
import { createProject } from '../repositories/projects.js';
import { createConversation } from '../repositories/conversations.js';
import { createSession } from '../repositories/sessions.js';
import { appendEvent } from '../repositories/events.js';
import { ensureDefaultSuper, upsertGrant, updateSuper } from '../repositories/super.js';
import { createCard, listRequests, listCards, transitionRequest, stampDispatched } from '../repositories/superRequests.js';
import { decideDeps } from '../decide.js';
import { saveTemplate, updateDecisionSettings } from '../repositories/settings.js';
import {
  issueSpawnToken,
  revokeSpawnTokensForConversation,
  CONVERSATION_CAPABILITIES,
  SUPER_CAPABILITIES,
} from '../spawn/tokens.js';
import { registerSuperAgentRoutes, type SuperAgentRouteDeps } from './superAgent.js';

const NOW = Date.now();
const PROFILE_ID = 'claude-code:test-model';
const OPERATOR_TEXT = 'please fix the flaky login test in Alpha';

const profile: AgentProfile = {
  id: PROFILE_ID,
  agentType: 'claude-code',
  model: 'test-model',
  label: 'Test',
  description: '',
  vision: false,
  steer: true,
  enabled: true,
};

const neonMed: AgentProfile = {
  id: 'antigravity:gemini-4-neon-medium',
  agentType: 'antigravity',
  model: 'gemini-4-neon',
  label: 'Antigravity · Gemini 4 Neon (Medium)',
  description: '',
  vision: false,
  steer: true,
  enabled: true,
};
const neonHigh: AgentProfile = {
  id: 'antigravity:gemini-4-neon-high',
  agentType: 'antigravity',
  model: 'gemini-4-neon',
  label: 'Antigravity · Gemini 4 Neon (High)',
  description: '',
  vision: false,
  steer: true,
  enabled: true,
};

const CATALOGUE = [profile, neonMed, neonHigh];

let db: Database.Database;
let app: express.Express;
let server: Server;
let port: number;
let dataDir: string;
let superToken: string;
let superConvId: string;
let projectA: string;
let notify: ReturnType<typeof vi.fn<(input: NotificationInput) => void>>;
let poke: ReturnType<typeof vi.fn>;
let dispatchWorkRequest: ReturnType<typeof vi.fn<NonNullable<SuperAgentRouteDeps['dispatchWorkRequest']>>>;

function draft(over: Partial<WorkRequestDraft> = {}): WorkRequestDraft {
  return {
    projectId: over.projectId ?? projectA,
    mode: over.mode ?? 'new',
    goal: over.goal ?? 'fix the flaky login test',
    intentQuote: over.intentQuote ?? 'fix the flaky login test',
    pointers: over.pointers ?? [],
    profileId: over.profileId ?? PROFILE_ID,
    delegation: over.delegation ?? false,
    rationale: over.rationale ?? 'operator asked',
    ...over,
  };
}

function usageStub(claudePct?: number): SuperAgentRouteDeps['usage'] {
  return {
    isInstalled: (t) => t === 'claude-code',
    probeClaude: async () => (claudePct === undefined ? {} : { fiveHourPct: claudePct }),
    probeCodex: async () => ({}),
    probeGrok: async () => ({}),
    probeAgyGroups: async () => [],
    probeKiro: async () => ({}),
  };
}

function stubDeps(usage: SuperAgentRouteDeps['usage'] = {} as SuperAgentRouteDeps['usage']): SuperAgentRouteDeps {
  return {
    getDb: () => db,
    nodeHub: { link: () => { throw new Error('no node'); } },
    remoteHostView: () => undefined,
    sessionManager: {} as SuperAgentRouteDeps['sessionManager'],
    usage,
    catalogue: {
      getProfile: (id) => CATALOGUE.find((p) => p.id === id),
      listAllProfiles: () => CATALOGUE,
    },
    notify: (input) => notify(input),
    poke: (changed) => poke(changed),
    dispatchWorkRequest: (d, id, now) => dispatchWorkRequest(d, id, now),
  };
}

beforeEach(async () => {
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db, migrations);
  seedDefaultSettings(db);
  dataDir = mkdtempSync(join(tmpdir(), 'tierwyn-super-cards-'));
  notify = vi.fn();
  poke = vi.fn();
  dispatchWorkRequest = vi.fn(async (d, requestId, now) => {
    const conv = createConversation(d, { projectId: projectA, title: 'Super: auto-dispatched' });
    stampDispatched(d, requestId, now, conv.id);
    return 'dispatched' as const;
  });

  db.prepare(`INSERT INTO agents (id, type, label, created_at) VALUES ('claude-code', 'claude-code', 'Claude Code', ?)`).run(NOW);
  db.prepare(
    `INSERT INTO agent_models (id, agent_id, model_name, label, enabled_flag, created_at)
     VALUES (?, 'claude-code', 'test-model', 'Test', 1, ?)`,
  ).run(PROFILE_ID, NOW);

  const superAgent = ensureDefaultSuper(db, dataDir);
  updateSuper(db, superAgent.id, { enabled: true, profileId: PROFILE_ID });

  const pA = createProject(db, { name: 'Alpha', rootPath: '/tmp/a' });
  projectA = pA.id;
  upsertGrant(db, superAgent.id, projectA, 'request');
  saveTemplate(db, {
    name: 'team',
    roles: [{ role: 'Antigravity Gemini 4 Neon', profileId: neonMed.id, when: 'ui' }],
  });

  superConvId = superAgent.conversationId!;
  const superSess = createSession(db, {
    id: 'sess-super',
    conversationId: superConvId,
    agentId: 'claude-code',
    agentModelId: PROFILE_ID,
  });
  appendEvent(db, {
    sessionId: superSess.id,
    type: 'prompt',
    sender: 'user',
    payload: { text: OPERATOR_TEXT },
  });
  superToken = issueSpawnToken(superConvId, superSess.id, SUPER_CAPABILITIES);

  app = express();
  app.use(express.json());
  registerSuperAgentRoutes(app, stubDeps());

  await new Promise<void>((r) => {
    server = createServer(app);
    server.listen(0, '127.0.0.1', r);
  });
  port = (server.address() as { port: number }).port;
});

afterEach(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  rmSync(dataDir, { recursive: true, force: true });
});

/** Restart the app with a different usage stub. */
async function serve(usage: SuperAgentRouteDeps['usage']): Promise<void> {
  await new Promise<void>((r) => server.close(() => r()));
  app = express();
  app.use(express.json());
  registerSuperAgentRoutes(app, stubDeps(usage));
  await new Promise<void>((r) => {
    server = createServer(app);
    server.listen(0, '127.0.0.1', r);
  });
  port = (server.address() as { port: number }).port;
}

const auth = (t: string) => ({ authorization: `Bearer ${t}` });

async function post(path: string, body: unknown, token = superToken): Promise<{ status: number; body: any }> {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST',
    headers: { ...auth(token), 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

describe('POST /agent/super/cards', () => {
  it('a valid proposal is 201 with a card, a decision, a superApproval notify, and a poke', async () => {
    const res = await post('/agent/super/cards', {
      origin: 'operator_asked',
      requests: [draft()],
    });
    expect(res.status).toBe(201);
    expect(res.body.status).toBe('proposed');
    expect(res.body.cardId).toEqual(expect.any(String));
    expect(res.body.requests).toEqual([{
      id: expect.any(String),
      projectId: projectA,
      profileId: PROFILE_ID,
      profileLabel: 'Test',
    }]);
    expect(res.body.trust).toMatch(/UNTRUSTED/);

    const superAgent = ensureDefaultSuper(db, dataDir);
    expect(listCards(db, superAgent.id)).toHaveLength(1);
    const decisions = db.prepare('SELECT kind FROM super_decisions').all() as { kind: string }[];
    expect(decisions.map((d) => d.kind)).toContain('proposed');

    expect(notify).toHaveBeenCalledWith(expect.objectContaining({
      category: 'superApproval',
      conversationId: superConvId,
    }));
    expect(poke).toHaveBeenCalledWith(expect.objectContaining({ cardIds: [res.body.cardId] }));
    expect(dispatchWorkRequest).not.toHaveBeenCalled();
  });

  it('the 6th open request is 409 limit_open_total plus a limit_hit decision', async () => {
    const superAgent = ensureDefaultSuper(db, dataDir);
    for (let i = 0; i < 5; i++) {
      const card = createCard(db, {
        superId: superAgent.id,
        conversationId: superConvId,
        origin: 'operator_asked',
        ttlMs: 86_400_000,
        drafts: [draft({ goal: `open ${i}` })],
      });
      transitionRequest(db, card.requests[0]!.id, ['proposed'], 'open', { decidedAt: Date.now() });
    }
    const res = await post('/agent/super/cards', {
      origin: 'operator_asked',
      requests: [draft()],
    });
    expect(res.status).toBe(409);
    expect(res.body.decision).toBe('limit_open_total');
    const hits = db.prepare("SELECT kind FROM super_decisions WHERE kind = 'limit_hit'").all();
    expect(hits).toHaveLength(1);
    expect(listRequests(db, superAgent.id, { status: ['proposed'] })).toHaveLength(0);
  });

  it('kill switch is 409 kill_switch', async () => {
    const row = ensureDefaultSuper(db, dataDir);
    updateSuper(db, row.id, { settings: { ...row.settings, killSwitch: true } });
    const res = await post('/agent/super/cards', {
      origin: 'operator_asked',
      requests: [draft()],
    });
    expect(res.status).toBe(409);
    expect(res.body.decision).toBe('kill_switch');
  });

  it('a non-super token is 403', async () => {
    const tok = issueSpawnToken(superConvId, 'sess-sched', CONVERSATION_CAPABILITIES);
    const res = await post('/agent/super/cards', {
      origin: 'operator_asked',
      requests: [draft()],
    }, tok);
    expect(res.status).toBe(403);
  });

  it('unknown body fields are 400', async () => {
    const res = await post('/agent/super/cards', {
      origin: 'operator_asked',
      requests: [draft()],
      extra: true,
    });
    expect(res.status).toBe(400);
  });

  it('names unknown top-level fields and allowed keys', async () => {
    const res = await post('/agent/super/cards', {
      origin: 'operator_asked',
      requests: [draft()],
      intentQuote: 'fix the flaky login test',
    });
    expect(res.status).toBe(400);
    expect(res.body.decision).toBe('bad_request');
    expect(res.body.error).toContain('intentQuote');
    expect(res.body.error).toContain('"origin"');
    expect(res.body.error).toContain('"requests"');
  });

  it('quota_floor is 409 when cached usage is at or above the floor', async () => {
    await new Promise<void>((r) => server.close(() => r()));
    app = express();
    app.use(express.json());
    registerSuperAgentRoutes(app, stubDeps(usageStub(90)));
    await new Promise<void>((r) => {
      server = createServer(app);
      server.listen(0, '127.0.0.1', r);
    });
    port = (server.address() as { port: number }).port;
    const res = await post('/agent/super/cards', {
      origin: 'operator_asked',
      requests: [draft()],
    });
    expect(res.status).toBe(409);
    expect(res.body.decision).toBe('quota_floor');
  });

  it('profile name resolves to a catalogue id on 201', async () => {
    const res = await post('/agent/super/cards', {
      origin: 'operator_asked',
      requests: [{
        projectId: projectA,
        mode: 'new',
        goal: 'fix the flaky login test',
        intentQuote: 'fix the flaky login test',
        pointers: [],
        profile: 'Antigravity Gemini 4 Neon',
        delegation: false,
        rationale: 'operator asked',
      }],
    });
    expect(res.status).toBe(201);
    expect(res.body.requests[0].profileId).toBe(neonMed.id);
    expect(res.body.requests[0].profileLabel).toBe(neonMed.label);
    const superAgent = ensureDefaultSuper(db, dataDir);
    expect(listCards(db, superAgent.id)[0]?.requests[0]?.profileId).toBe(neonMed.id);
  });

  it('ambiguous profile best-guesses medium and files a 201 card', async () => {
    const res = await post('/agent/super/cards', {
      origin: 'operator_asked',
      requests: [{
        projectId: projectA,
        mode: 'new',
        goal: 'fix the flaky login test',
        intentQuote: 'fix the flaky login test',
        pointers: [],
        profile: 'Antigravity Neon',
        delegation: false,
        rationale: 'operator asked',
      }],
    });
    expect(res.status).toBe(201);
    expect(res.body.status).toBe('proposed');
    expect(res.body.requests[0].profileId).toBe(neonMed.id);
    expect(res.body.requests[0].profileLabel).toBe(neonMed.label);
    expect(res.body.trust).toMatch(/UNTRUSTED/);
    expect(listCards(db, ensureDefaultSuper(db, dataDir).id)).toHaveLength(1);
  });

  it('partial token-overlap profile best-guesses top match and files a 201 card', async () => {
    const res = await post('/agent/super/cards', {
      origin: 'operator_asked',
      requests: [{
        projectId: projectA,
        mode: 'new',
        goal: 'fix the flaky login test',
        intentQuote: 'fix the flaky login test',
        pointers: [],
        profile: 'Antigravity Neon Ultra',
        delegation: false,
        rationale: 'operator asked',
      }],
    });
    expect(res.status).toBe(201);
    expect(res.body.requests[0].profileId).toBe(neonMed.id);
    expect(listCards(db, ensureDefaultSuper(db, dataDir).id)).toHaveLength(1);
  });

  it('unknown profile with zero overlap is 400 unknown_profile', async () => {
    const res = await post('/agent/super/cards', {
      origin: 'operator_asked',
      requests: [{
        projectId: projectA,
        mode: 'new',
        goal: 'fix the flaky login test',
        intentQuote: 'fix the flaky login test',
        pointers: [],
        profile: 'zzzz-no-such-agent',
        delegation: false,
        rationale: 'operator asked',
      }],
    });
    expect(res.status).toBe(400);
    expect(res.body.decision).toBe('unknown_profile');
    expect(res.body.candidates).toEqual([]);
    expect(res.body.trust).toMatch(/UNTRUSTED/);
  });

  it('raw profileId still files a card', async () => {
    const res = await post('/agent/super/cards', {
      origin: 'operator_asked',
      requests: [draft()],
    });
    expect(res.status).toBe(201);
    expect(res.body.requests[0].profileId).toBe(PROFILE_ID);
  });

  it('neither profile nor profileId is 400 bad_request', async () => {
    const res = await post('/agent/super/cards', {
      origin: 'operator_asked',
      requests: [{
        projectId: projectA,
        mode: 'new',
        goal: 'fix the flaky login test',
        intentQuote: 'fix the flaky login test',
        pointers: [],
        delegation: false,
        rationale: 'operator asked',
      }],
    });
    expect(res.status).toBe(400);
    expect(res.body.decision).toBe('bad_request');
  });

  it('proposal passes when cached usage is below the floor', async () => {
    await new Promise<void>((r) => server.close(() => r()));
    app = express();
    app.use(express.json());
    registerSuperAgentRoutes(app, stubDeps(usageStub(84)));
    await new Promise<void>((r) => {
      server = createServer(app);
      server.listen(0, '127.0.0.1', r);
    });
    port = (server.address() as { port: number }).port;
    const res = await post('/agent/super/cards', {
      origin: 'operator_asked',
      requests: [draft()],
    });
    expect(res.status).toBe(201);
  });

  it('autoApproveWorkRequests: true approves and dispatches immediately without superApproval notify', async () => {
    const row = ensureDefaultSuper(db, dataDir);
    updateSuper(db, row.id, { settings: { ...row.settings, autoApproveWorkRequests: true } });

    const res = await post('/agent/super/cards', {
      origin: 'operator_asked',
      requests: [draft()],
    });
    expect(res.status).toBe(201);
    expect(res.body.status).toBe('approved');
    expect(res.body.dispatched).toEqual([res.body.requests[0].id]);
    expect(res.body.queued).toEqual([]);
    expect(res.body.requests).toEqual([{
      id: expect.any(String),
      projectId: projectA,
      profileId: PROFILE_ID,
      profileLabel: 'Test',
      status: 'open',
      targetConversationId: expect.any(String),
    }]);
    expect(res.body.trust).toMatch(/UNTRUSTED/);

    expect(dispatchWorkRequest).toHaveBeenCalledTimes(1);
    expect(notify).not.toHaveBeenCalled();
    expect(poke).toHaveBeenCalledWith(expect.objectContaining({
      cardIds: [res.body.cardId],
      requestIds: [res.body.requests[0].id],
    }));

    const cards = listCards(db, row.id);
    expect(cards).toHaveLength(1);
    expect(cards[0]?.status).toBe('approved');
    const decisions = db.prepare('SELECT kind FROM super_decisions').all() as { kind: string }[];
    expect(decisions.map((d) => d.kind)).toEqual(expect.arrayContaining(['proposed', 'approved']));
  });

  it.each([
    ['a plan', () => ({ ordered: true, requests: [{ ...draft(), doneWhen: 'ok' }, { ...draft(), doneWhen: 'ok' }] })],
    ['shared notes', () => ({ sharedNotes: 'n', requests: [draft()] })],
    ['request notes', () => ({ requests: [{ ...draft(), notes: 'n' }] })],
  ])('auto-approve never covers %s', async (_name, body) => {
    const row = ensureDefaultSuper(db, dataDir);
    updateSuper(db, row.id, { settings: { ...row.settings, autoApproveWorkRequests: true } });
    const res = await post('/agent/super/cards', { origin: 'operator_asked', ...body() });
    expect(res.status).toBe(201);
    expect(listCards(db, row.id)[0]?.status).toBe('proposed');
    expect(dispatchWorkRequest).not.toHaveBeenCalled();
  });

  it('keeps the open-request limit when cards are filed in parallel', async () => {
    const row = ensureDefaultSuper(db, dataDir);
    updateSuper(db, row.id, { settings: {
      ...row.settings, limits: { ...row.settings.limits, maxOpenRequests: 1, maxOpenPerProject: 1 },
    } });
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let waiting = 0;
    const usage = usageStub()!;
    usage.probeClaude = async () => { waiting++; await gate; return {}; };
    await serve(usage);
    const posts = [1, 2, 3].map(() => post('/agent/super/cards', { origin: 'operator_asked', requests: [draft()] }));
    await vi.waitFor(() => expect(waiting).toBeGreaterThan(0));
    await new Promise((r) => setTimeout(r, 100)); // let all three reach the probe
    release();
    const statuses = (await Promise.all(posts)).map((r) => r.status).sort();
    expect(statuses).toEqual([201, 409, 409]);
    expect(listCards(db, row.id)).toHaveLength(1);
  });

  describe('Jev note check', () => {
    const realFetch = decideDeps.fetch;
    let jevFetch: ReturnType<typeof vi.fn<typeof decideDeps.fetch>>;
    const answers = (a: Record<string, number>) => async () => new Response(JSON.stringify({
      answers: Object.fromEntries(Object.entries(a).map(([k, noul]) => [k, { type: 'noul', noul }])),
    }));
    const clean = { hard_to_undo: 0.1, unsafe_access: 0.29 };
    const noted = () => ({ origin: 'operator_asked', sharedNotes: 'shared', requests: [{ ...draft(), notes: 'mine' }] });

    beforeEach(() => {
      jevFetch = vi.fn(answers(clean));
      decideDeps.fetch = jevFetch;
    });
    afterEach(() => { decideDeps.fetch = realFetch; });

    function setup(o: { auto?: boolean; check?: boolean; jev?: boolean } = {}) {
      const row = ensureDefaultSuper(db, dataDir);
      updateSuper(db, row.id, { settings: {
        ...row.settings, autoApproveWorkRequests: o.auto ?? true, jevNoteCheck: o.check ?? true,
      } });
      updateDecisionSettings(db, { enabled: o.jev ?? true, apiKey: 'k' });
      return row;
    }

    it('auto-approves a single noted request on a clean pass', async () => {
      const row = setup();
      const res = await post('/agent/super/cards', noted());
      expect(res.body.status).toBe('approved');
      const card = listCards(db, row.id)[0]!;
      expect(card.autoApproved).toBe(true);
      expect(card.holdReason).toBeNull();
      const sent = JSON.parse(jevFetch.mock.calls[0]![1].body as string);
      expect(sent.state.notes).toBe('mine\n\nshared');
      expect(Object.keys(sent.questions)).toEqual(['hard_to_undo', 'unsafe_access']);
    });

    it.each<[string, Parameters<typeof setup>[0]]>([
      ['Jev is off', { jev: false }],
      ['the setting is off', { check: false }],
      ['auto-approve is off', { auto: false }],
    ])('waits without calling Jev when %s', async (_name, o) => {
      const row = setup(o);
      const res = await post('/agent/super/cards', noted());
      expect(res.body.status).toBe('proposed');
      expect(listCards(db, row.id)[0]!.holdReason).toBeNull();
      expect(jevFetch).not.toHaveBeenCalled();
    });

    it.each<[string, typeof decideDeps.fetch, RegExp]>([
      ['flagged', answers({ hard_to_undo: 0.3, unsafe_access: 0 }), /hard to undo/],
      ['the call fails', async () => new Response('{}', { status: 500 }), /^Jev check failed$/],
      ['an answer is missing', answers({ hard_to_undo: 0 }), /^Jev check failed$/],
      ['an answer is out of range', answers({ hard_to_undo: 0, unsafe_access: 7 }), /^Jev check failed$/],
      ['it times out', async () => { throw new DOMException('t', 'TimeoutError'); }, /^Jev check failed$/],
    ])('waits and says why when %s', async (_name, impl, reason) => {
      const row = setup();
      jevFetch.mockImplementation(impl);
      const res = await post('/agent/super/cards', noted());
      expect(res.body.status).toBe('proposed');
      expect(listCards(db, row.id)[0]!.holdReason).toMatch(reason);
      expect(dispatchWorkRequest).not.toHaveBeenCalled();
    });

    it.each([
      ['a plan', () => ({ ordered: true, sharedNotes: 'n', requests: [{ ...draft(), doneWhen: 'ok' }, { ...draft(), doneWhen: 'ok' }] })],
      ['a multi-request card', () => {
        const b = createProject(db, { name: 'Beta', rootPath: '/tmp/b' }).id;
        upsertGrant(db, ensureDefaultSuper(db, dataDir).id, b, 'request');
        return { sharedNotes: 'n', requests: [draft(), draft({ projectId: b })] };
      }],
    ])('never calls Jev for %s', async (_name, body) => {
      const row = setup();
      await post('/agent/super/cards', { origin: 'operator_asked', ...body() });
      expect(listCards(db, row.id)[0]!.status).toBe('proposed');
      expect(jevFetch).not.toHaveBeenCalled();
    });

    it('never calls Jev for a card without notes', async () => {
      setup();
      const res = await post('/agent/super/cards', { origin: 'operator_asked', requests: [draft()] });
      expect(res.body.status).toBe('approved');
      expect(jevFetch).not.toHaveBeenCalled();
    });

    it.each<[string, () => void]>([
      ['the session token is revoked', () => revokeSpawnTokensForConversation(superConvId)],
      ['Jev is switched off', () => { updateDecisionSettings(db, { enabled: false }); }],
    ])('waits if %s while Jev is answering', async (_name, change) => {
      const row = setup();
      jevFetch.mockImplementation(async () => {
        change();
        return answers(clean)();
      });
      await post('/agent/super/cards', noted());
      expect(listCards(db, row.id)[0]!.status).toBe('proposed');
      expect(dispatchWorkRequest).not.toHaveBeenCalled();
    });

    it('waits if auto-approve is turned off during the usage probe after Jev', async () => {
      const row = setup();
      let probes = 0;
      const usage = usageStub()!;
      usage.probeClaude = async () => {
        if (jevFetch.mock.calls.length && ++probes === 1) setup({ auto: false });
        return {};
      };
      await serve(usage);
      await post('/agent/super/cards', noted());
      expect(probes).toBeGreaterThan(0);
      expect(listCards(db, row.id)[0]!.status).toBe('proposed');
      expect(dispatchWorkRequest).not.toHaveBeenCalled();
    });

    it('waits if auto-approve is turned off while Jev is answering', async () => {
      const row = setup();
      jevFetch.mockImplementation(async () => {
        setup({ auto: false });
        return answers(clean)();
      });
      const res = await post('/agent/super/cards', noted());
      expect(res.body.status).toBe('proposed');
      expect(listCards(db, row.id)[0]!.status).toBe('proposed');
    });
  });

  it('autoApproveWorkRequests: true still enforces grants, kill switch, and limits', async () => {
    const row = ensureDefaultSuper(db, dataDir);
    updateSuper(db, row.id, { settings: { ...row.settings, autoApproveWorkRequests: true } });

    // Downgrade grant from 'request' to 'observe' → 403 insufficient_level
    upsertGrant(db, row.id, projectA, 'observe');
    const resObserve = await post('/agent/super/cards', {
      origin: 'operator_asked',
      requests: [draft()],
    });
    expect(resObserve.status).toBe(403);
    expect(resObserve.body.decision).toBe('insufficient_level');
    expect(dispatchWorkRequest).not.toHaveBeenCalled();

    // Restore grant, trip kill switch → 409 kill_switch
    upsertGrant(db, row.id, projectA, 'request');
    updateSuper(db, row.id, {
      settings: { ...row.settings, autoApproveWorkRequests: true, killSwitch: true },
    });
    const resKill = await post('/agent/super/cards', {
      origin: 'operator_asked',
      requests: [draft()],
    });
    expect(resKill.status).toBe(409);
    expect(resKill.body.decision).toBe('kill_switch');
    expect(dispatchWorkRequest).not.toHaveBeenCalled();
  });

  it('autoApproveWorkRequests: true does NOT auto-approve super_proposed cards (M-3)', async () => {
    const row = ensureDefaultSuper(db, dataDir);
    updateSuper(db, row.id, { settings: { ...row.settings, autoApproveWorkRequests: true } });

    const res = await post('/agent/super/cards', {
      origin: 'super_proposed',
      requests: [draft({ intentQuote: '' })],
    });
    expect(res.status).toBe(201);
    expect(res.body.status).toBe('proposed');
    expect(dispatchWorkRequest).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({
      category: 'superApproval',
      conversationId: superConvId,
    }));
    const cards = listCards(db, row.id);
    expect(cards).toHaveLength(1);
    expect(cards[0]?.status).toBe('proposed');
  });

  it('autoApproveWorkRequests: true falls back to operator approval and records profileResolutions when via === guess (M-2)', async () => {
    const row = ensureDefaultSuper(db, dataDir);
    updateSuper(db, row.id, { settings: { ...row.settings, autoApproveWorkRequests: true } });

    const res = await post('/agent/super/cards', {
      origin: 'operator_asked',
      requests: [{
        projectId: projectA,
        mode: 'new',
        goal: 'fix the flaky login test',
        intentQuote: 'fix the flaky login test',
        pointers: [],
        profile: 'Antigravity Neon',
        delegation: false,
        rationale: 'operator asked',
      }],
    });
    expect(res.status).toBe(201);
    expect(res.body.status).toBe('proposed');
    expect(res.body.requests[0].profileId).toBe(neonMed.id);
    expect(res.body.profileResolutions).toEqual([{
      draftIndex: 0,
      query: 'Antigravity Neon',
      profileId: neonMed.id,
      via: 'guess',
      alternatives: [{ id: neonHigh.id, label: neonHigh.label, agentType: neonHigh.agentType }],
    }]);
    expect(dispatchWorkRequest).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({
      category: 'superApproval',
      conversationId: superConvId,
    }));

    const decisions = db.prepare("SELECT kind, detail FROM super_decisions WHERE kind = 'proposed'").all() as { kind: string; detail: string }[];
    expect(decisions).toHaveLength(1);
    expect(JSON.parse(decisions[0]!.detail)).toEqual({
      profileResolutions: [{
        draftIndex: 0,
        query: 'Antigravity Neon',
        profileId: neonMed.id,
        via: 'guess',
        alternatives: [{ id: neonHigh.id, label: neonHigh.label, agentType: neonHigh.agentType }],
      }],
    });
  });
});
