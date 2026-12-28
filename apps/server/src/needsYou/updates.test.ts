import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import Database from 'better-sqlite3';
import type { ServerFrame } from '@tierwyn/shared';
import { runMigrations } from '../db/migrate.js';
import { migrations } from '../db/migrations/index.js';
import { seedDefaultSettings } from '../db/seed.js';
import { createProject } from '../repositories/projects.js';
import { createConversation } from '../repositories/conversations.js';
import { createSession } from '../repositories/sessions.js';
import { appendEvent } from '../repositories/events.js';
import { createSuper, ensureDefaultSuper } from '../repositories/super.js';
import { createGlobalTask } from '../repositories/globalTasks.js';
import { updateGlobalTasksSettings } from '../repositories/settings.js';
import { createTimer, setTimerError, setTimersChangedListener } from '../repositories/conversationTimers.js';
import { SessionHub } from '../sessionHub.js';
import { createNeedsYouScheduler, shouldPokeNeedsYou } from './updates.js';

const NOW = 1_800_000_000_000;
const PROFILE_ID = 'claude-code:test-model';

let db: Database.Database;
let dataDir: string;
let projectA: string;
let convA: string;
let convB: string;
let sessA: string;
let sessB: string;

beforeEach(() => {
  vi.useFakeTimers();
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db, migrations);
  seedDefaultSettings(db);
  dataDir = mkdtempSync(join(tmpdir(), 'tierwyn-ny-upd-'));

  db.prepare(`INSERT INTO agents (id, type, label, created_at) VALUES ('claude-code', 'claude-code', 'Claude Code', ?)`).run(NOW);
  db.prepare(
    `INSERT INTO agent_models (id, agent_id, model_name, label, enabled_flag, created_at)
     VALUES (?, 'claude-code', 'test-model', 'Test', 1, ?)`,
  ).run(PROFILE_ID, NOW);

  const pA = createProject(db, { name: 'Alpha', rootPath: '/tmp/ny-u-a' });
  projectA = pA.id;
  convA = createConversation(db, { projectId: pA.id, title: 'Chat A' }).id;
  convB = createConversation(db, { projectId: pA.id, title: 'Chat B' }).id;
  sessA = createSession(db, { id: 'sess-a', conversationId: convA, agentId: 'claude-code', agentModelId: PROFILE_ID }).id;
  sessB = createSession(db, { id: 'sess-b', conversationId: convB, agentId: 'claude-code', agentModelId: PROFILE_ID }).id;
  db.prepare(`UPDATE conversations SET updated_at = ? WHERE id IN (?, ?)`).run(NOW, convA, convB);
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('shouldPokeNeedsYou', () => {
  it('ignores its own frames (needs_you_updated, super_updated) and accepts trigger frames', () => {
    expect(shouldPokeNeedsYou({ type: 'needs_you_updated' })).toBe(false);
    expect(shouldPokeNeedsYou({ type: 'super_updated', superId: 's1', needsYou: 1 })).toBe(false);
    expect(shouldPokeNeedsYou({ type: 'session_ended' })).toBe(true);
    expect(shouldPokeNeedsYou({ type: 'conversation_updated' })).toBe(true);
    expect(shouldPokeNeedsYou({ type: 'conversations_changed' })).toBe(true);
    expect(shouldPokeNeedsYou({ type: 'global_task_updated' })).toBe(true);
    expect(shouldPokeNeedsYou({ type: 'timers_changed' })).toBe(true);
    expect(shouldPokeNeedsYou({ type: 'spawn_request_updated' })).toBe(true);
    expect(shouldPokeNeedsYou({ type: 'schedule_updated' })).toBe(true);
  });
});

describe('createNeedsYouScheduler', () => {
  it('swapping one item for another at the same count sends needs_you_updated; no change sends nothing', () => {
    const frames: ServerFrame[] = [];
    const sched = createNeedsYouScheduler({
      getDb: () => db,
      broadcastAll: (f) => { frames.push(f); },
      debounceMs: 100,
      tickMs: 0,
      now: () => NOW,
    });

    // Item A appears
    appendEvent(db, {
      sessionId: sessA, type: 'status', payload: { status: 'error', message: 'err A' }, sender: 'agent', ts: NOW - 10, seq: 1,
    });
    sched.poke();
    vi.advanceTimersByTime(100);
    expect(frames.filter((f) => f.type === 'needs_you_updated')).toHaveLength(1);

    // No change -> no frame
    sched.poke();
    vi.advanceTimersByTime(100);
    expect(frames.filter((f) => f.type === 'needs_you_updated')).toHaveLength(1);

    // Swap: view convA (clears A) and error convB (adds B) -> count is still 1, signature changed!
    db.prepare(`UPDATE conversations SET last_viewed_at = ? WHERE id = ?`).run(NOW, convA);
    appendEvent(db, {
      sessionId: sessB, type: 'status', payload: { status: 'error', message: 'err B' }, sender: 'agent', ts: NOW - 5, seq: 1,
    });
    sched.poke();
    vi.advanceTimersByTime(100);
    expect(frames.filter((f) => f.type === 'needs_you_updated')).toHaveLength(2);
    sched.stop();
  });

  it('only affected Coordinators receive super_updated', () => {
    const s1 = ensureDefaultSuper(db, dataDir);
    const s2 = createSuper(db, dataDir, { name: 'Second', profileId: null });
    const frames: ServerFrame[] = [];
    const sched = createNeedsYouScheduler({
      getDb: () => db,
      broadcastAll: (f) => { frames.push(f); },
      debounceMs: 50,
      tickMs: 0,
      now: () => NOW,
    });

    // Initial flush announces both supers
    sched.poke();
    vi.advanceTimersByTime(50);
    expect(frames.filter((f) => f.type === 'super_updated')).toHaveLength(2);
    frames.length = 0;

    // Add an error in s1's own project -> only s1 changes
    const s1Conv = createConversation(db, { projectId: s1.projectId!, title: 'S1 inbox' }).id;
    db.prepare(`UPDATE conversations SET updated_at = ? WHERE id = ?`).run(NOW, s1Conv);
    const s1Sess = createSession(db, { id: 's1-sess', conversationId: s1Conv, agentId: 'claude-code', agentModelId: PROFILE_ID }).id;
    appendEvent(db, {
      sessionId: s1Sess, type: 'status', payload: { status: 'error', message: 's1 failed' }, sender: 'agent', ts: NOW - 5, seq: 1,
    });

    sched.poke();
    vi.advanceTimersByTime(50);
    const superFrames = frames.filter((f): f is Extract<ServerFrame, { type: 'super_updated' }> => f.type === 'super_updated');
    expect(superFrames).toHaveLength(1);
    expect(superFrames[0]).toMatchObject({ superId: s1.id, needsYou: 1 });
    expect(s2.id).not.toBe(s1.id);
    sched.stop();
  });

  it('periodic tick announces a task that becomes stale while the hub is quiet', () => {
    updateGlobalTasksSettings(db, { enabled: true, staleAfterHours: 1 });
    let clock = NOW;
    createGlobalTask(db, {
      projectId: projectA, conversationId: convA, sessionId: sessA,
      conversationTitle: 'Chat A', title: 'Soon stale', description: '', testing: '', progress: '',
      now: NOW - 58 * 60_000, // 58 minutes old -> not yet stale
    });

    const frames: ServerFrame[] = [];
    const sched = createNeedsYouScheduler({
      getDb: () => db,
      broadcastAll: (f) => { frames.push(f); },
      debounceMs: 100,
      tickMs: 5 * 60_000,
      now: () => clock,
    });

    // Initial baseline flush: 0 items
    sched.poke();
    vi.advanceTimersByTime(100);
    expect(frames.filter((f) => f.type === 'needs_you_updated')).toHaveLength(1);
    frames.length = 0;

    // Advance clock by 5 minutes so the task crosses the 1h stale threshold
    clock += 5 * 60_000;
    vi.advanceTimersByTime(5 * 60_000 + 100);
    expect(frames.filter((f) => f.type === 'needs_you_updated')).toHaveLength(1);
    sched.stop();
  });

  it('S8: a throwing probe in flush() is caught, logs warning, preserves changed hints, and next poke succeeds', () => {
    const s1 = ensureDefaultSuper(db, dataDir);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const frames: ServerFrame[] = [];
    let shouldThrow = true;
    const sched = createNeedsYouScheduler({
      getDb: () => db,
      broadcastAll: (f) => { frames.push(f); },
      debounceMs: 50,
      tickMs: 0,
      now: () => NOW,
      probe: {
        inFlight: () => {
          if (shouldThrow) throw new Error('transient db glitch');
          return [];
        },
        usagePending: () => false,
      },
    });

    try {
      sched.poke({ cardIds: ['card-1'] });
      expect(() => vi.advanceTimersByTime(50)).not.toThrow();
      expect(warn).toHaveBeenCalled();
      expect(frames).toContainEqual({
        type: 'super_updated',
        superId: s1.id,
        needsYou: 0,
        changed: { cardIds: ['card-1'] },
      });

      // Recovery: next poke succeeds normally
      frames.length = 0;
      shouldThrow = false;
      sched.poke();
      vi.advanceTimersByTime(50);
      expect(frames.filter((f) => f.type === 'needs_you_updated')).toHaveLength(1);
    } finally {
      sched.stop();
      warn.mockRestore();
    }
  });

  it('SessionHub.setOnBroadcastAll pokes the scheduler end-to-end', () => {
    const hub = new SessionHub();
    const frames: ServerFrame[] = [];
    const sched = createNeedsYouScheduler({
      getDb: () => db,
      broadcastAll: (f) => { frames.push(f); },
      debounceMs: 50,
      tickMs: 0,
      now: () => NOW,
    });
    hub.setOnBroadcastAll((f) => {
      if (shouldPokeNeedsYou(f)) sched.poke();
    });

    try {
      hub.broadcastAll({ type: 'spawn_request_updated', conversationId: convA });
      vi.advanceTimersByTime(50);
      expect(frames.filter((f) => f.type === 'needs_you_updated')).toHaveLength(1);
    } finally {
      hub.setOnBroadcastAll(undefined);
      sched.stop();
    }
  });

  it('S7: setTimerError notifies timers_changed listener with the conversation id', () => {
    const notified: string[][] = [];
    setTimersChangedListener((ids) => { notified.push(ids); });
    try {
      const t = createTimer(db, {
        conversationId: convA, prompt: 'hi', profileId: PROFILE_ID, fireAtMs: NOW + 1000, origin: 'operator',
      });
      setTimerError(db, t.id, 'late delivery failure');
      vi.runAllTimers();
      expect(notified.flat()).toContain(convA);
    } finally {
      setTimersChangedListener(null);
    }
  });
});
