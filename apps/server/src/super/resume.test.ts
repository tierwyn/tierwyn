import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { runMigrations } from '../db/migrate.js';
import { migrations } from '../db/migrations/index.js';
import { seedDefaultSettings, seedCatalogue } from '../db/seed.js';
import { createProject } from '../repositories/projects.js';
import { createConversation } from '../repositories/conversations.js';
import { appendEvent } from '../repositories/events.js';
import { updateCompactionSettings } from '../repositories/settings.js';
import {
  decideInboxResume,
  resolveIsolatedResumeOverride,
  superOccupancyTokens,
} from './resume.js';

const NOW = 1_800_000_000_000;
const MIN = 60_000;

function insertSession(
  db: Database.Database,
  row: {
    id: string;
    conversationId: string;
    agentId?: string;
    agentModelId?: string;
    nativeSessionId?: string | null;
    contextWindowPct?: number | null;
    createdAt: number;
    updatedAt?: number;
  },
): void {
  db.prepare(
    `INSERT INTO sessions (
       id, conversation_id, agent_id, agent_model_id, native_session_id,
       context_window_pct, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.id,
    row.conversationId,
    row.agentId ?? 'claude-code',
    row.agentModelId ?? 'claude-code:sonnet-4.6',
    row.nativeSessionId ?? null,
    row.contextWindowPct ?? null,
    row.createdAt,
    row.updatedAt ?? row.createdAt,
  );
}

describe('decideInboxResume', () => {
  let db: Database.Database;
  let conversationId: string;

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    runMigrations(db, migrations);
    seedDefaultSettings(db);
    seedCatalogue(db);
    const proj = createProject(db, { name: 'SuperProj', rootPath: '/tmp/super' });
    const conv = createConversation(db, { projectId: proj.id, title: 'Super Inbox' });
    conversationId = conv.id;
  });

  afterEach(() => {
    db.close();
  });

  const ctx200k = () => 200_000;

  it('first: returns fresh when no prior sessions exist', () => {
    const d = decideInboxResume(db, {
      conversationId,
      now: NOW,
      contextWindowFor: ctx200k,
    });
    expect(d).toEqual({ override: 'fresh', reason: 'first' });
  });

  it('idle: returns fresh when last event is 61 min ago', () => {
    insertSession(db, {
      id: 's1',
      conversationId,
      nativeSessionId: 'nat-1',
      contextWindowPct: 10,
      createdAt: NOW - 61 * MIN,
    });
    appendEvent(db, {
      sessionId: 's1',
      type: 'prompt',
      sender: 'user',
      ts: NOW - 61 * MIN,
      payload: { text: 'hello' },
    });

    const d = decideInboxResume(db, {
      conversationId,
      now: NOW,
      contextWindowFor: ctx200k,
    });
    expect(d).toEqual({ override: 'fresh', reason: 'idle' });
  });

  it('idle boundary: returns idle when last event is exactly 60 min ago', () => {
    insertSession(db, {
      id: 's1',
      conversationId,
      nativeSessionId: 'nat-1',
      contextWindowPct: 10,
      createdAt: NOW - 60 * MIN,
    });
    appendEvent(db, {
      sessionId: 's1',
      type: 'prompt',
      sender: 'user',
      ts: NOW - 60 * MIN,
      payload: { text: 'boundary' },
    });

    const d = decideInboxResume(db, {
      conversationId,
      now: NOW,
      contextWindowFor: ctx200k,
    });
    expect(d).toEqual({ override: 'fresh', reason: 'idle' });
  });

  it('custom idleResetMinutes: 0 forces always-fresh even 1 min ago; custom 120m stays flowing at 90m', () => {
    insertSession(db, {
      id: 's1',
      conversationId,
      nativeSessionId: 'nat-1',
      contextWindowPct: 10,
      createdAt: NOW - 90 * MIN,
    });
    appendEvent(db, {
      sessionId: 's1',
      type: 'prompt',
      sender: 'user',
      ts: NOW - 90 * MIN,
      payload: { text: 'recent enough for 120m' },
    });

    const flowing = decideInboxResume(db, {
      conversationId,
      now: NOW,
      idleResetMinutes: 120,
      contextWindowFor: ctx200k,
    });
    expect(flowing.reason).toBe('flowing');
    expect(flowing.override).toBeUndefined();

    // Update event to 1 min ago and test idleResetMinutes = 0
    appendEvent(db, {
      sessionId: 's1',
      type: 'prompt',
      sender: 'user',
      ts: NOW - 1 * MIN,
      payload: { text: 'just now' },
    });
    const alwaysFresh = decideInboxResume(db, {
      conversationId,
      now: NOW,
      idleResetMinutes: 0,
      contextWindowFor: ctx200k,
    });
    expect(alwaysFresh).toEqual({ override: 'fresh', reason: 'idle' });
  });

  it('budget: returns summary when flowing and occupancy >= 100K (60% of 200K = 120K)', () => {
    insertSession(db, {
      id: 's1',
      conversationId,
      nativeSessionId: 'nat-1',
      contextWindowPct: 60,
      createdAt: NOW - 5 * MIN,
    });
    appendEvent(db, {
      sessionId: 's1',
      type: 'prompt',
      sender: 'user',
      ts: NOW - 5 * MIN,
      payload: { text: 'working' },
    });

    const d = decideInboxResume(db, {
      conversationId,
      now: NOW,
      contextWindowFor: ctx200k,
    });
    expect(d).toEqual({ override: 'summary', reason: 'budget', occupancy: 120_000 });
  });

  it('budget with compaction disabled: falls back to fresh instead of summary', () => {
    updateCompactionSettings(db, { compactionEnabled: false });
    insertSession(db, {
      id: 's1',
      conversationId,
      nativeSessionId: 'nat-1',
      contextWindowPct: 60,
      createdAt: NOW - 5 * MIN,
    });
    appendEvent(db, {
      sessionId: 's1',
      type: 'prompt',
      sender: 'user',
      ts: NOW - 5 * MIN,
      payload: { text: 'working' },
    });

    const d = decideInboxResume(db, {
      conversationId,
      now: NOW,
      contextWindowFor: ctx200k,
    });
    expect(d).toEqual({ override: 'fresh', reason: 'budget', occupancy: 120_000 });
  });

  it('flowing: returns undefined override when 5 min ago and occupancy < 100K (25% of 200K = 50K)', () => {
    insertSession(db, {
      id: 's1',
      conversationId,
      nativeSessionId: 'nat-1',
      contextWindowPct: 25,
      createdAt: NOW - 5 * MIN,
    });
    appendEvent(db, {
      sessionId: 's1',
      type: 'prompt',
      sender: 'user',
      ts: NOW - 5 * MIN,
      payload: { text: 'flowing' },
    });

    const d = decideInboxResume(db, {
      conversationId,
      now: NOW,
      contextWindowFor: ctx200k,
    });
    expect(d).toEqual({ override: undefined, reason: 'flowing', occupancy: 50_000 });
  });

  it('fallback estimate: triggers budget when pct is null and native chain events >= 100K tokens', () => {
    insertSession(db, {
      id: 's1',
      conversationId,
      nativeSessionId: 'nat-chain',
      contextWindowPct: null,
      createdAt: NOW - 10 * MIN,
    });
    insertSession(db, {
      id: 's2',
      conversationId,
      nativeSessionId: 'nat-chain',
      contextWindowPct: null,
      createdAt: NOW - 5 * MIN,
    });
    // Using fast chars/4 estimator: 480_000 chars = 120K tokens across the two sessions in the chain
    appendEvent(db, {
      sessionId: 's1',
      type: 'message',
      sender: 'agent',
      ts: NOW - 10 * MIN,
      payload: { chunk: 'word '.repeat(48_000), final: true },
    });
    appendEvent(db, {
      sessionId: 's2',
      type: 'message',
      sender: 'agent',
      ts: NOW - 5 * MIN,
      payload: { chunk: 'text '.repeat(48_000), final: true },
    });

    const d = decideInboxResume(db, {
      conversationId,
      now: NOW,
      contextWindowFor: () => undefined,
      estimate: (t) => Math.ceil(t.length / 4),
    });
    expect(d.reason).toBe('budget');
    expect(d.override).toBe('summary');
    expect(d.occupancy).toBeGreaterThanOrEqual(100_000);
  });

  it('fallback chain scope: ignores heavy events from an older native session id', () => {
    insertSession(db, {
      id: 's-old',
      conversationId,
      nativeSessionId: 'nat-old',
      contextWindowPct: null,
      createdAt: NOW - 20 * MIN,
    });
    insertSession(db, {
      id: 's-cur',
      conversationId,
      nativeSessionId: 'nat-cur',
      contextWindowPct: null,
      createdAt: NOW - 5 * MIN,
    });
    appendEvent(db, {
      sessionId: 's-old',
      type: 'message',
      sender: 'agent',
      ts: NOW - 20 * MIN,
      payload: { chunk: 'old '.repeat(120_000), final: true },
    });
    appendEvent(db, {
      sessionId: 's-cur',
      type: 'message',
      sender: 'agent',
      ts: NOW - 5 * MIN,
      payload: { chunk: 'short reply', final: true },
    });

    const d = decideInboxResume(db, {
      conversationId,
      now: NOW,
      contextWindowFor: () => undefined,
      estimate: (t) => Math.ceil(t.length / 4),
    });
    expect(d.reason).toBe('flowing');
    expect(d.override).toBeUndefined();
    expect(d.occupancy).toBeLessThan(1000);
  });

  it('excludes new empty session row when excludeSessionId is passed', () => {
    insertSession(db, {
      id: 's-prior',
      conversationId,
      nativeSessionId: 'nat-1',
      contextWindowPct: 60,
      createdAt: NOW - 5 * MIN,
    });
    appendEvent(db, {
      sessionId: 's-prior',
      type: 'prompt',
      sender: 'user',
      ts: NOW - 5 * MIN,
      payload: { text: 'prior' },
    });
    insertSession(db, {
      id: 's-new',
      conversationId,
      nativeSessionId: null,
      contextWindowPct: null,
      createdAt: NOW,
    });

    const d = decideInboxResume(db, {
      conversationId,
      excludeSessionId: 's-new',
      now: NOW,
      contextWindowFor: ctx200k,
    });
    expect(d).toEqual({ override: 'summary', reason: 'budget', occupancy: 120_000 });
  });

  it('decideInboxResume respects custom compactAtTokens threshold', () => {
    insertSession(db, {
      id: 's-custom',
      conversationId,
      nativeSessionId: 'nat-1',
      contextWindowPct: 25, // 50_000 of 200k
      createdAt: NOW - 5 * MIN,
    });
    appendEvent(db, {
      sessionId: 's-custom',
      type: 'prompt',
      sender: 'user',
      ts: NOW - 5 * MIN,
      payload: { text: 'hello' },
    });

    const under = decideInboxResume(db, {
      conversationId,
      now: NOW,
      compactAtTokens: 60_000,
      contextWindowFor: ctx200k,
    });
    expect(under).toEqual({ override: undefined, reason: 'flowing', occupancy: 50_000 });

    const over = decideInboxResume(db, {
      conversationId,
      now: NOW,
      compactAtTokens: 40_000,
      contextWindowFor: ctx200k,
    });
    expect(over).toEqual({ override: 'summary', reason: 'budget', occupancy: 50_000 });
  });

  it('resolveIsolatedResumeOverride: cross-agent inside window -> summary; after idle -> fresh; same agent flowing -> undefined', () => {
    expect(resolveIsolatedResumeOverride({
      explicitOverride: undefined,
      decision: { override: undefined, reason: 'flowing', occupancy: 1000 },
      incomingAgent: 'claude-code',
      lastSessionAgent: 'claude-code',
    })).toBeUndefined();

    expect(resolveIsolatedResumeOverride({
      explicitOverride: undefined,
      decision: { override: undefined, reason: 'flowing', occupancy: 1000 },
      incomingAgent: 'codex',
      lastSessionAgent: 'claude-code',
    })).toBe('summary');

    expect(resolveIsolatedResumeOverride({
      explicitOverride: undefined,
      decision: { override: 'fresh', reason: 'budget', occupancy: 120_000 },
      incomingAgent: 'codex',
      lastSessionAgent: 'claude-code',
    })).toBe('summary');

    expect(resolveIsolatedResumeOverride({
      explicitOverride: undefined,
      decision: { override: 'fresh', reason: 'idle' },
      incomingAgent: 'codex',
      lastSessionAgent: 'claude-code',
    })).toBe('fresh');

    expect(resolveIsolatedResumeOverride({
      explicitOverride: undefined,
      decision: { override: 'fresh', reason: 'first' },
      incomingAgent: 'codex',
      lastSessionAgent: undefined,
    })).toBe('fresh');

    expect(resolveIsolatedResumeOverride({
      explicitOverride: 'transcript',
      decision: { override: 'fresh', reason: 'idle' },
      incomingAgent: 'codex',
      lastSessionAgent: 'claude-code',
    })).toBe('transcript');
  });

  it('superOccupancyTokens uses only last.id events when nativeSessionId is absent', () => {
    insertSession(db, {
      id: 's1',
      conversationId,
      nativeSessionId: null,
      contextWindowPct: null,
      createdAt: NOW - 5 * MIN,
    });
    appendEvent(db, {
      sessionId: 's1',
      type: 'message',
      sender: 'agent',
      ts: NOW - 5 * MIN,
      payload: { chunk: 'hello world', final: true },
    });
    const occ = superOccupancyTokens(
      db,
      { id: 's1', conversationId, createdAt: NOW - 5 * MIN, updatedAt: NOW - 5 * MIN },
      undefined,
    );
    expect(occ).toBeGreaterThan(0);
    expect(occ).toBeLessThan(100);
  });
});
