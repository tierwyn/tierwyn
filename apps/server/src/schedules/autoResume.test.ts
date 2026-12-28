import { describe, it, expect, vi } from 'vitest';
import Database from 'better-sqlite3';
import type { SpawnMarker, SpawnTemplate } from '@tierwyn/shared';
import { runMigrations } from '../db/migrate.js';
import { migrations } from '../db/migrations/index.js';
import { seedCatalogue, seedDefaultSettings, enableAllAgents } from '../db/seed.js';
import { setDb } from '../db/index.js';
import { catalogue } from '../catalogue.js';
import { createProject } from '../repositories/projects.js';
import {
  createConversation, markStopped, setConversationArchived, deleteConversation,
} from '../repositories/conversations.js';
import { createSession } from '../repositories/sessions.js';
import { appendEvent } from '../repositories/events.js';
import { createSpawnEdge } from '../repositories/spawnEdges.js';
import { getCompactionSettings, updateCompactionSettings, saveTemplate, deleteTemplate } from '../repositories/settings.js';
import {
  createTimer, listPendingTimers, claimDueTimers, closeAutoResumeEpisode,
} from '../repositories/conversationTimers.js';
import { createAutoResume, mayAutoResume } from './autoResume.js';
import type { LimitCandidate, ProbeVerdict, UsageCardInput } from './usageLimitWatcher.js';
import { createUsageCardProbe } from '../usageProbe.js';

const A = 'claude-code:opus-4.8';
const B = 'claude-code:haiku-4.5';
const C = 'claude-code:sonnet-4.6';
const X = 'codex:gpt-5.5';
const NOW = 1_000_000_000;
const MIN = 60_000;

const card = (limited: boolean): UsageCardInput => ({
  id: 'c', label: 'CARD-SECRET', installed: true, ok: true,
  groups: [{ id: 'd', label: 'd', fiveHourPct: limited ? 100 : 1 }],
});

interface Opts {
  child?: boolean;
  role?: string[];
  childTemplateRole?: string[];
  chat?: string[];
  mode?: 'off' | 'delegates' | 'all';
  limited?: string[];          // model names whose probe reads limited
  onProbe?: () => void;
  busy?: () => boolean;
  clock?: () => number;
}

const template = (name: string, ids: string[]): SpawnTemplate => ({
  name, roles: [{ role: 'impl', profileId: ids[0]!, when: 'w', fallbackProfileIds: ids.slice(1) }],
});

function setup(o: Opts = {}) {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db, migrations);
  seedCatalogue(db);
  enableAllAgents(db);
  seedDefaultSettings(db);
  setDb(db);
  catalogue.load(db);
  const project = createProject(db, { name: 'P', rootPath: '/tmp/proj' });
  if (o.role) saveTemplate(db, template('t', o.role));
  if (o.childTemplateRole) saveTemplate(db, template('other', o.childTemplateRole));
  const parent = createConversation(db, { projectId: project.id, title: 'Parent' });
  db.prepare('UPDATE conversations SET template_name = ? WHERE id = ?').run('t', parent.id);
  const child = o.child ?? !!o.role;
  const conv = createConversation(db, {
    projectId: project.id, title: 'Kid', ...(child ? { parentConversationId: parent.id } : {}),
  });
  if (child) {
    createSpawnEdge(db, {
      parentConversationId: parent.id, childConversationId: conv.id,
      role: 'impl', profileId: (o.role ?? [A])[0], notifyParent: true,
    });
    if (o.childTemplateRole) db.prepare('UPDATE conversations SET template_name = ? WHERE id = ?').run('other', conv.id);
  }
  updateCompactionSettings(db, {
    chatFallbackProfileIds: o.chat ?? [], usageAutoResume: o.mode ?? 'delegates',
  });

  const markers: Array<{ conversationId: string; marker: SpawnMarker }> = [];
  const notify = vi.fn();
  let seq = 0;
  const event = (conversationId: string, sessionId: string, type: string, payload: unknown, ts: number) =>
    appendEvent(db, { sessionId, type: type as never, payload: payload as never, sender: 'system', seq: seq++, ts });
  const session = (conversationId: string, profileId: string, createdAt = NOW - 10_000) => {
    const id = `s${seq++}`;
    const agent = db.prepare('SELECT agent_id FROM agent_models WHERE id = ?').get(profileId) as { agent_id: string };
    createSession(db, { id, conversationId, agentId: agent.agent_id, agentModelId: profileId });
    db.prepare('UPDATE sessions SET created_at = ? WHERE id = ?').run(createdAt, id);
    return id;
  };
  const auto = createAutoResume({
    getDb: () => db,
    getSettings: () => getCompactionSettings(db),
    now: () => o.clock?.() ?? NOW,
    random: () => 0,
    probeUsageCard: async (_agent, model) => {
      o.onProbe?.();
      return card((o.limited ?? []).includes(model));
    },
    isAgentInstalled: () => true,
    remoteHostView: () => undefined,
    isBusy: () => o.busy?.() ?? false,
    recordMarker: (conversationId, marker) => {
      markers.push({ conversationId, marker });
      const s = db.prepare('SELECT id FROM sessions WHERE conversation_id = ? ORDER BY created_at DESC').get(conversationId) as { id: string } | undefined;
      if (s) event(conversationId, s.id, 'message', { chunk: marker.text, spawnMarker: marker }, NOW);
    },
    notify,
  });

  /** A limited turn on `profileId`; returns the candidate. */
  const turn = (profileId: string, extra: Partial<LimitCandidate> = {}): LimitCandidate => {
    const sessionId = session(conv.id, profileId);
    event(conv.id, sessionId, 'prompt', { text: 'ORIGINAL' }, NOW - 5_000);
    return { conversationId: conv.id, sessionId, at: NOW - 1_000, reason: 'error_text', ...extra };
  };
  const limit = (c: LimitCandidate, resetsAt: number | null = null) =>
    auto.onLimited(c, { kind: 'limited', resetsAt, cardLabel: 'CARD-SECRET' } as Extract<ProbeVerdict, { kind: 'limited' }>);
  const pending = () => listPendingTimers(db, conv.id);
  const notices = () => markers.filter((m) => m.conversationId === conv.id).map((m) => m.marker);
  const outcome = () => notices().at(-1)?.usageLimit?.outcome;
  const deliver = () => claimDueTimers(db, NOW + 10 * 24 * 60 * MIN);
  return { db, project, parent, conv, auto, turn, limit, pending, notices, outcome, markers, notify, deliver, session, event };
}

describe('onLimited: pair choice', () => {
  it('switches a child to the next role profile with a notice', async () => {
    const t = setup({ role: [A, B, C] });
    await t.limit(t.turn(A));
    const [timer] = t.pending();
    expect(timer).toMatchObject({ profileId: B, attempt: 1, origin: 'auto-resume', fireAtMs: NOW + MIN });
    expect(timer!.prompt).not.toContain('ORIGINAL');
    expect(timer!.prompt).toContain('reached its usage limit');
    expect(t.outcome()).toBe('switching');
    expect(t.notices()[0]!.childConversationId).toBe('');
    const parentCopy = t.markers.find((m) => m.conversationId === t.parent.id)!.marker;
    expect(parentCopy).toMatchObject({ kind: 'usage_limit', childConversationId: t.conv.id, childTitle: 'Kid' });
    expect(parentCopy.usageLimit).toBeUndefined();
  });

  it('tries the entries after the current one first', async () => {
    const t = setup({ role: [A, B, C] });
    await t.limit(t.turn(B));
    expect(t.pending()[0]!.profileId).toBe(C);
    const u = setup({ role: [A, B, C], limited: ['claude-sonnet-4-6'] });
    await u.limit(u.turn(B));
    expect(u.pending()[0]!.profileId).toBe(A);
  });

  it("uses the parent's role list, never the child's own template", async () => {
    const t = setup({ role: [A, B], childTemplateRole: [A, C] });
    await t.limit(t.turn(A));
    expect(t.pending()[0]!.profileId).toBe(B);
  });

  it('is manual when the role or template is gone, or has no fallbacks', async () => {
    const t = setup({ role: [A, B] });
    deleteTemplate(t.db, 't');
    await t.limit(t.turn(A));
    expect(t.pending()).toEqual([]);
    expect(t.outcome()).toBe('manual');
    const u = setup({ role: [A] });
    await u.limit(u.turn(A));
    expect(u.pending()).toEqual([]);
    expect(u.outcome()).toBe('manual');
  });
});

describe('onLimited: settings and exclusions', () => {
  it('honours off / delegates / all', async () => {
    const off = setup({ role: [A, B], mode: 'off' });
    await off.limit(off.turn(A));
    expect(off.pending()).toEqual([]);
    expect(off.outcome()).toBe('manual');

    const main = setup({ chat: [A, B] });
    await main.limit(main.turn(A));
    expect(main.pending()).toEqual([]);
    expect(main.outcome()).toBe('manual');

    const all = setup({ chat: [A, B], mode: 'all' });
    await all.limit(all.turn(A));
    expect(all.pending()[0]!.profileId).toBe(B);

    const empty = setup({ mode: 'all' });
    await empty.limit(empty.turn(A));
    expect(empty.pending()).toEqual([]);
    expect(empty.outcome()).toBe('manual');
  });

  it('creates no timer for schedule runs, archived, system, Super, isolated or Grok Bot', async () => {
    const run = setup({ chat: [A, B], mode: 'all' });
    run.db.prepare('UPDATE conversations SET parent_conversation_id = ? WHERE id = ?').run(run.parent.id, run.conv.id);
    await run.limit(run.turn(A));
    expect(run.pending()).toEqual([]);

    const arch = setup({ chat: [A, B], mode: 'all' });
    const ac = arch.turn(A);
    setConversationArchived(arch.db, arch.conv.id, true);
    await arch.limit(ac);
    expect(arch.pending()).toEqual([]);
    expect(arch.notices()).toEqual([]);

    for (const sql of [
      "UPDATE projects SET system = 1",
      "UPDATE projects SET kind = 'isolated'",
    ]) {
      const t = setup({ chat: [A, B], mode: 'all' });
      const c = t.turn(A);
      t.db.prepare(sql).run();
      await t.limit(c);
      expect(t.pending()).toEqual([]);
      expect(t.notices()).toEqual([]);
    }

    const sup = setup({ chat: [A, B], mode: 'all' });
    sup.db.prepare(
      "INSERT INTO super_agents (id, name, enabled, project_id, settings, created_at) VALUES ('su','S',1,?,'{}',1)",
    ).run(sup.project.id);
    await sup.limit(sup.turn(A));
    expect(sup.pending()).toEqual([]);
    expect(sup.notices()).toEqual([]);

    const bot = setup({ chat: [A, B], mode: 'all' });
    await bot.limit(bot.turn('grok-bot:default'));
    expect(bot.pending()).toEqual([]);
    expect(bot.notices()).toEqual([]);
  });
});

describe('onLimited: waiting, attempts, options', () => {
  const allLimited = { role: [A, B], limited: ['claude-haiku-4-5'] };
  const waitFire = async (t: ReturnType<typeof setup>, resetsAt: number | null) => {
    await t.limit(t.turn(A), resetsAt);
    return t.pending()[0]?.fireAtMs;
  };

  it('waits on the current pair until the reset', async () => {
    const t = setup(allLimited);
    expect(await waitFire(t, NOW + 30 * MIN)).toBe(NOW + 32 * MIN);
    expect(t.pending()[0]!.profileId).toBe(A);
    expect(t.outcome()).toBe('waiting');
    expect(await waitFire(setup(allLimited), null)).toBe(NOW + 60 * MIN);
    expect(await waitFire(setup(allLimited), NOW - 60 * MIN)).toBe(NOW + MIN);
  });

  it('backs off 15 and 45 minutes on later attempts, then gives up', async () => {
    const t = setup(allLimited);
    const fires: number[] = [];
    for (let i = 0; i < 3; i++) {
      fires.push((await waitFire(t, NOW + 30 * MIN))!);
      t.deliver();
    }
    expect(fires.map((f) => (f - NOW) / MIN)).toEqual([32, 47, 77]);
    await t.limit(t.turn(A), NOW + 30 * MIN);
    expect(t.pending()).toEqual([]);
    expect(t.outcome()).toBe('gave_up');
    expect(t.markers.filter((m) => m.conversationId === t.parent.id).at(-1)!.marker.text).toContain('used up');
    closeAutoResumeEpisode(t.db, t.conv.id);
    await t.limit(t.turn(A), NOW + 30 * MIN);
    expect(t.pending()[0]!.attempt).toBe(1);
  });

  it('respects the deferral cap, and cap 0 still switches', async () => {
    const t = setup(allLimited);
    updateCompactionSettings(t.db, { usageAutoResumeMaxDeferMs: 10 * MIN });
    expect(await waitFire(t, NOW + 30 * MIN)).toBeUndefined();
    expect(t.outcome()).toBe('manual');
    const z = setup(allLimited);
    updateCompactionSettings(z.db, { usageAutoResumeMaxDeferMs: 0 });
    expect(await waitFire(z, NOW - MIN)).toBeUndefined();
    const s = setup({ role: [A, B] });
    updateCompactionSettings(s.db, { usageAutoResumeMaxDeferMs: 0 });
    await s.limit(s.turn(A));
    expect(s.pending()[0]!.profileId).toBe(B);
  });

  it('carries per-turn options only to the same agent', async () => {
    const t = setup({ role: [A, X, B] });
    await t.limit(t.turn(A, { options: { restricted: true }, effort: 'high' }));
    expect(t.pending()[0]).toMatchObject({ profileId: B, effort: 'high', options: { restricted: true } });
    const u = setup({ role: [A, X] });
    await u.limit(u.turn(A, { options: { restricted: true } }));
    // No same-agent entry: no switch, it waits on the current pair instead.
    expect(u.pending()[0]!.profileId).toBe(A);
    expect(u.outcome()).toBe('waiting');
  });
});

describe('onLimited: final re-check', () => {
  const race = async (act: (t: ReturnType<typeof setup>) => void) => {
    let t!: ReturnType<typeof setup>;
    t = setup({ role: [A, B], onProbe: () => act(t) });
    const c = t.turn(A);
    const sentence = await t.limit(c);
    expect(sentence).toBe('superseded by newer activity');
    expect(t.markers).toEqual([]);
    return t;
  };

  it('drops after a new prompt, newer session, stop, delete or switch-off', async () => {
    await race((t) => t.event(t.conv.id, t.session(t.conv.id, A, NOW - 9_999_999), 'prompt', { text: 'n' }, NOW));
    await race((t) => { t.session(t.conv.id, A, NOW); });
    await race((t) => markStopped(t.db, t.conv.id, NOW));
    await race((t) => { deleteConversation(t.db, t.conv.id); });
    const off = await race((t) => { updateCompactionSettings(t.db, { usageAutoResume: 'off' }); });
    expect(off.pending()).toEqual([]);
  });

  it('keeps a pending agent-resume row and ignores operator rows', async () => {
    const t = setup({ role: [A, B] });
    const c = t.turn(A);
    createTimer(t.db, { conversationId: t.conv.id, prompt: 'p', profileId: A, fireAtMs: NOW + MIN, origin: 'agent-resume' });
    await t.limit(c);
    expect(t.pending()).toHaveLength(1);
    expect(t.outcome()).toBe('manual');
    const u = setup({ role: [A, B] });
    const d = u.turn(A);
    createTimer(u.db, { conversationId: u.conv.id, prompt: 'p', profileId: A, fireAtMs: NOW + MIN });
    await u.limit(d);
    expect(u.pending()).toHaveLength(2);
  });

  it('never puts card text in the notice or push', async () => {
    const t = setup({ role: [A, B] });
    await t.limit(t.turn(A));
    expect(JSON.stringify([t.markers, t.notify.mock.calls])).not.toContain('CARD-SECRET');
  });
});

describe('review fixes', () => {
  it('schedules nothing if the role drops the current profile during the probe', async () => {
    const t = setup({
      role: [A, B], limited: ['haiku-4.5', 'claude-haiku-4-5'],
      onProbe: () => saveTemplate(t.db, template('t', [C, B])),
    });
    await t.limit(t.turn(A), NOW + 30 * MIN);
    expect(t.pending()).toEqual([]);
  });

  it('a failed delivery still names the limited model, not the fallback', async () => {
    const t = setup({ role: [A, B] });
    await t.limit(t.turn(A));
    t.deliver();
    t.auto.deliveryFailed(t.conv.id, B);
    expect(t.notices().at(-1)?.usageLimit?.profileId).toBe(A);
    expect(t.notify.mock.calls.at(-1)?.[0].body).toContain(catalogue.getProfile(B)!.label);
  });
});

describe('options and continueOn', () => {
  it('lists rotated entries with limited and unavailable state', async () => {
    const t = setup({ role: [A, B, C], mode: 'off', limited: ['claude-haiku-4-5'] });
    await t.limit(t.turn(A, { options: { restricted: true } }));
    t.db.prepare('UPDATE agent_models SET enabled_flag = 0 WHERE id = ?').run(C);
    catalogue.load(t.db);
    const opts = await t.auto.options(t.conv.id);
    expect(opts.map((o) => o.profileId)).toEqual([B, C]);
    expect(opts[0]).toMatchObject({ limited: true, agentType: 'claude-code' });
    expect(opts[1]!.unavailable).toBe('disabled');
  });

  it('flags dropped options for another agent', async () => {
    const t = setup({ role: [A, X], mode: 'off' });
    await t.limit(t.turn(A, { options: { restricted: true } }));
    expect((await t.auto.options(t.conv.id))[0]!.dropsOptions).toBe(true);
    const r = await t.auto.continueOn(t.conv.id, X);
    expect(r).toMatchObject({ ok: true });
    expect(t.pending()[0]!.options).toBeNull();
  });

  it('rejects off-list, current, disabled, busy and stale', async () => {
    let busy = false;
    const t = setup({ role: [A, B, C], mode: 'off', busy: () => busy });
    const c = t.turn(A);
    await t.limit(c);
    t.db.prepare('UPDATE agent_models SET enabled_flag = 0 WHERE id = ?').run(C);
    catalogue.load(t.db);
    for (const id of [X, A, C]) expect(await t.auto.continueOn(t.conv.id, id)).toMatchObject({ ok: false, status: 400 });
    expect(await t.auto.continueOn('nope', B)).toMatchObject({ status: 404 });
    busy = true;
    expect(await t.auto.continueOn(t.conv.id, B)).toMatchObject({ status: 409 });
    busy = false;
    t.event(t.conv.id, c.sessionId, 'prompt', { text: 'next' }, NOW);
    expect(await t.auto.continueOn(t.conv.id, B)).toMatchObject({ status: 409 });
    expect(await t.auto.options(t.conv.id)).toEqual([]);
  });

  it('a manual continue offers and delivers any model when the role has no fallbacks', async () => {
    const t = setup({ role: [A] });
    await t.limit(t.turn(A));
    expect((await t.auto.options(t.conv.id)).map((o) => o.profileId)).toContain(X);
    expect(await t.auto.continueOn(t.conv.id, X)).toMatchObject({ ok: true });
    const [timer] = t.deliver();
    expect(t.auto.checkDelivery(timer!, NOW + 1)).toBe('deliver');
  });

  it('a limited entry succeeds, replaces a pending wait, with attempt 0', async () => {
    const t = setup({ role: [A, B], limited: ['claude-haiku-4-5'] });
    await t.limit(t.turn(A, { options: { restricted: true }, effort: 'low' }), NOW + 30 * MIN);
    const [wait] = t.pending();
    const r = await t.auto.continueOn(t.conv.id, B);
    expect(r.ok).toBe(true);
    const [timer] = t.pending();
    expect(t.pending()).toHaveLength(1);
    expect(timer!.id).not.toBe(wait!.id);
    expect(timer).toMatchObject({ profileId: B, attempt: 0, fireAtMs: NOW, effort: 'low', options: { restricted: true } });
  });

  it('deliveryFailed records a manual notice that keeps the snapshot', async () => {
    const t = setup({ role: [A, B] });
    await t.limit(t.turn(A, { options: { restricted: true } }));
    t.notify.mockClear();
    t.auto.deliveryFailed(t.conv.id, B);
    expect(t.notices().at(-1)!.usageLimit).toMatchObject({ outcome: 'manual', options: { restricted: true } });
    expect(t.notify.mock.calls[0]![0].body).toContain('could not start on');
  });

  it('mayAutoResume needs a setting, a next pair and attempts', () => {
    const t = setup({ role: [A, B] });
    t.session(t.conv.id, A);
    expect(mayAutoResume(t.db, t.conv.id, A)).toBe(true);
    updateCompactionSettings(t.db, { usageAutoResume: 'off' });
    expect(mayAutoResume(t.db, t.conv.id, A)).toBe(false);
    const u = setup({ role: [A] });
    expect(mayAutoResume(u.db, u.conv.id, A)).toBe(false);
  });
});

describe('adversarial review: fire-time check', () => {
  /** A scheduled child switch A → B, claimed like the sweep does. */
  const claimed = async (o: Opts = { role: [A, B] }) => {
    const t = setup(o);
    await t.limit(t.turn(A));
    const [timer] = t.deliver();
    return { t, timer: timer!, check: () => t.auto.checkDelivery(timer!, NOW + 1) };
  };

  it('delivers when nothing changed', async () => {
    expect((await claimed()).check()).toBe('deliver');
  });

  it('refuses after the role, template, setting or archive state changes', async () => {
    const changes: Array<(t: ReturnType<typeof setup>) => void> = [
      (t) => saveTemplate(t.db, template('t', [A, C])),
      (t) => deleteTemplate(t.db, 't'),
      (t) => { updateCompactionSettings(t.db, { usageAutoResume: 'off' }); },
      (t) => { setConversationArchived(t.db, t.conv.id, true); },
    ];
    for (const change of changes) {
      const { t, check } = await claimed();
      change(t);
      expect(check()).toBe('refused');
    }
  });

  it('refuses when a main chat drops the chosen model from its list', async () => {
    const { t, check } = await claimed({ chat: [A, B], mode: 'all' });
    updateCompactionSettings(t.db, { chatFallbackProfileIds: [A, C] });
    expect(check()).toBe('refused');
  });

  it('a manual continue ignores the setting but not the list', async () => {
    const t = setup({ role: [A, B], mode: 'off' });
    await t.limit(t.turn(A));
    await t.auto.continueOn(t.conv.id, B);
    const [timer] = t.deliver();
    expect(t.auto.checkDelivery(timer!, NOW + 1)).toBe('deliver');
    saveTemplate(t.db, template('t', [A, C]));
    expect(t.auto.checkDelivery(timer!, NOW + 1)).toBe('refused');
  });

  it('is superseded by a live turn, a prompt, a stop or a newer resume after the claim', async () => {
    let busy = false;
    const live = await claimed({ role: [A, B], busy: () => busy });
    busy = true;
    expect(live.check()).toBe('superseded');
    const changes: Array<(t: ReturnType<typeof setup>) => void> = [
      (t) => t.event(t.conv.id, t.session(t.conv.id, A), 'prompt', { text: 'n' }, NOW + 2),
      (t) => markStopped(t.db, t.conv.id, NOW + 2),
      (t) => { createTimer(t.db, { conversationId: t.conv.id, prompt: 'p', profileId: B, fireAtMs: NOW, origin: 'auto-resume' }); },
    ];
    for (const change of changes) {
      const { t, check } = await claimed();
      change(t);
      expect(check()).toBe('superseded');
    }
  });
});

describe('adversarial review: scheduling guards', () => {
  it('never schedules a child to wait on a model outside its role', async () => {
    const t = setup({ role: [C, B], limited: ['claude-haiku-4-5', 'claude-sonnet-4-6'] });
    await t.limit(t.turn(A), NOW + 30 * MIN);
    expect(t.pending()).toEqual([]);
    expect(t.outcome()).toBe('manual');
  });

  it('lets a main chat wait on its own model when that is not listed', async () => {
    const t = setup({ chat: [B], mode: 'all', limited: ['claude-haiku-4-5'] });
    await t.limit(t.turn(A), NOW + 30 * MIN);
    expect(t.pending()[0]).toMatchObject({ profileId: A });
    const [timer] = t.deliver();
    expect(t.auto.checkDelivery(timer!, NOW + 1)).toBe('deliver');
  });

  it('creates nothing if a turn is live at the final re-check', async () => {
    let busy = false;
    const t = setup({ role: [A, B], busy: () => busy, onProbe: () => { busy = true; } });
    expect(await t.limit(t.turn(A))).toBe('superseded by newer activity');
    expect(t.pending()).toEqual([]);
  });

  it('creates nothing if the chosen model leaves the role during the probe', async () => {
    const t = setup({ role: [A, B], onProbe: () => saveTemplate(t.db, template('t', [A, C])) });
    expect(await t.limit(t.turn(A))).toBe('superseded by newer activity');
    expect(t.pending()).toEqual([]);
  });

  it('continueOn refuses a turn that started while it was selecting', async () => {
    const answers: boolean[] = [];
    const t = setup({ role: [A, B], mode: 'off', busy: () => answers.shift() ?? false });
    await t.limit(t.turn(A));
    answers.push(false, true);
    expect(await t.auto.continueOn(t.conv.id, B)).toMatchObject({ ok: false, status: 409 });
    expect(t.pending()).toEqual([]);
  });

  it('counts the delay from after the probes', async () => {
    let now = NOW;
    const t = setup({ role: [A, B], clock: () => now, onProbe: () => { now = NOW + 45_000; } });
    await t.limit(t.turn(A));
    expect(t.pending()[0]!.fireAtMs).toBe(NOW + 45_000 + MIN);
  });

  it('a prompt in a newer session wins a same-millisecond tie with the notice', async () => {
    const t = setup({ role: [A, B], mode: 'off' });
    await t.limit(t.turn(A));
    const next = t.session(t.conv.id, A, NOW);
    appendEvent(t.db, { sessionId: next, type: 'prompt', payload: { text: 'n' }, sender: 'user', seq: 0, ts: NOW });
    expect(await t.auto.options(t.conv.id)).toEqual([]);
  });
});

describe('adversarial review: read-only voice turn', () => {
  it('keeps the restriction across agents, a second limit and a manual continue', async () => {
    const voice = (t: ReturnType<typeof setup>, text: string, extra: object) => {
      const sessionId = t.session(t.conv.id, A);
      t.event(t.conv.id, sessionId, 'prompt', { text, ...extra }, NOW - 5_000);
      return { conversationId: t.conv.id, sessionId, at: NOW - 1_000, reason: 'error_text' as const };
    };
    const t = setup({ role: [A, X] });
    await t.limit(voice(t, 'what is this?', { voiceCall: 'readonly' }));
    const [first] = t.deliver();
    expect(first!.profileId).toBe(X);
    expect(first!.prompt).toContain('read-only');
    const u = setup({ role: [A, B] });
    await u.limit(voice(u, first!.prompt, {}));
    expect(u.pending()[0]!.prompt).toContain('read-only');
    const m = setup({ role: [A, X], mode: 'off' });
    await m.limit(voice(m, 'q', { voiceCall: 'readonly' }));
    await m.auto.continueOn(m.conv.id, X);
    expect(m.pending()[0]!.prompt).toContain('read-only');
    const plain = setup({ role: [A, B] });
    await plain.limit(voice(plain, 'q', { voiceCall: true }));
    expect(plain.pending()[0]!.prompt).not.toContain('read-only');
  });
});

describe('usage card probe', () => {
  it('shares one usage build between concurrent probes, then builds afresh', async () => {
    const buildUsage = vi.fn(async () => ({ providers: [], builtins: [] }));
    const probe = createUsageCardProbe({ buildUsage });
    await Promise.all([probe('codex', 'a'), probe('pi', 'b'), probe('qwen', 'c')]);
    expect(buildUsage).toHaveBeenCalledTimes(1);
    await probe('codex', 'a');
    expect(buildUsage).toHaveBeenCalledTimes(2);
  });
});
