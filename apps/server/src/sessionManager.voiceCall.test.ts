import { describe, it, expect } from 'vitest';
import { EventEmitter } from 'events';
import Database from 'better-sqlite3';
import { runMigrations } from './db/migrate.js';
import { migrations } from './db/migrations/index.js';
import { seedCatalogue, seedDefaultSettings, enableAllAgents } from './db/seed.js';
import { setDb } from './db/index.js';
import { catalogue } from './catalogue.js';
import { registry } from './registry.js';
import { createProject } from './repositories/projects.js';
import { createConversation } from './repositories/conversations.js';
import { listEventsForConversation } from './repositories/events.js';
import { SessionManager } from './sessionManager.js';
import { VOICE_CALL_FRAME } from './voiceCall/frame.js';
import type { AgentAdapter, SessionConfig } from '@tierwyn/shared';

class CapturePromptAdapter implements AgentAdapter {
  private emitter = new EventEmitter();
  public prompts: string[] = [];
  streamEvents() { return this.emitter; }
  async start(_cfg: SessionConfig) {}
  async sendPrompt(text: string) {
    this.prompts.push(text);
    this.emitter.emit('event', { type: 'status', payload: { status: 'running' }, sessionId: '', seq: 1, ts: Date.now() });
    this.emitter.emit('event', { type: 'message', payload: { chunk: 'ok', final: true }, sessionId: '', seq: 2, ts: Date.now() });
    this.emitter.emit('event', { type: 'status', payload: { status: 'done' }, sessionId: '', seq: 3, ts: Date.now() });
    this.emitter.emit('end');
  }
  async stop() { this.emitter.emit('end'); }
  async listSessions() { return []; }
  async loadSession() {}
  async listModels() { return []; }
}

class InjectableCaptureAdapter implements AgentAdapter {
  private emitter = new EventEmitter();
  public steered: string[] = [];
  private getNextSteer?: () => Promise<{ text: string } | null>;
  streamEvents() { return this.emitter; }
  async steer(_text: string) {}
  async start(cfg: SessionConfig) {
    this.getNextSteer = cfg.getNextSteer;
    void this.pullLoop();
  }
  async sendPrompt() {
    this.emitter.emit('event', { type: 'status', payload: { status: 'running' }, sessionId: '', seq: 1, ts: Date.now() });
  }
  async pullLoop() {
    while (this.getNextSteer) {
      const next = await this.getNextSteer();
      if (!next) break;
      this.steered.push(next.text);
    }
  }
  finish() {
    this.emitter.emit('event', { type: 'status', payload: { status: 'done' }, sessionId: '', seq: 2, ts: Date.now() });
    this.emitter.emit('end');
  }
  async stop() {}
  async listSessions() { return []; }
  async loadSession() {}
  async listModels() { return []; }
}

function boot() {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db, migrations);
  seedCatalogue(db);
  enableAllAgents(db);
  seedDefaultSettings(db);
  setDb(db);
  catalogue.load(db);
  const p = createProject(db, { name: 'P', rootPath: '/tmp/proj' });
  const c = createConversation(db, { projectId: p.id, title: 'C' });
  return { db, projectId: p.id, conversationId: c.id };
}

function wait(ms = 20) {
  return new Promise((r) => setTimeout(r, ms));
}

describe('voice call adapter frame', () => {
  it('prefixes adapter-bound prompt text and leaves the persisted event verbatim', async () => {
    const { db, projectId, conversationId } = boot();
    const captured: CapturePromptAdapter[] = [];
    registry.register('claude-code', () => {
      const a = new CapturePromptAdapter();
      captured.push(a);
      return a;
    });
    const mgr = new SessionManager({ broadcast: () => {} });
    await mgr.handlePrompt({
      projectId, conversationId, agent: 'claude-code',
      model: 'claude-opus-4-8', profileId: 'claude-code:opus-4.8',
      text: 'run the tests',
      voiceCall: true,
    });
    await wait();
    const sent = captured.map((a) => a.prompts).flat().find((t) => t.includes('run the tests'));
    expect(sent).toBeDefined();
    expect(sent).toContain(VOICE_CALL_FRAME);
    expect(sent).toContain('run the tests');
    const prompt = listEventsForConversation(db, conversationId).find((e) => e.type === 'prompt')!;
    expect((prompt.payload as { text: string }).text).toBe('run the tests');
    expect((prompt.payload as { text: string }).text).not.toContain('Voice call:');
  });

  it('does not add the frame on a typed (non-voice) prompt', async () => {
    const { db, projectId, conversationId } = boot();
    const captured: CapturePromptAdapter[] = [];
    registry.register('claude-code', () => {
      const a = new CapturePromptAdapter();
      captured.push(a);
      return a;
    });
    const mgr = new SessionManager({ broadcast: () => {} });
    await mgr.handlePrompt({
      projectId, conversationId, agent: 'claude-code',
      model: 'claude-opus-4-8', profileId: 'claude-code:opus-4.8',
      text: 'run the tests',
    });
    await wait();
    const sent = captured.map((a) => a.prompts).flat().find((t) => t.includes('run the tests'));
    expect(sent).toBeDefined();
    expect(sent).not.toContain(VOICE_CALL_FRAME);
    const prompt = listEventsForConversation(db, conversationId).find((e) => e.type === 'prompt')!;
    expect((prompt.payload as { text: string }).text).toBe('run the tests');
  });

  it('prefixes adapter-bound steer text and leaves the persisted steer verbatim', async () => {
    const { db, projectId, conversationId } = boot();
    const made: InjectableCaptureAdapter[] = [];
    registry.register('claude-code', () => {
      const a = new InjectableCaptureAdapter();
      made.push(a);
      return a;
    });
    const mgr = new SessionManager({ broadcast: () => {} });
    const sid = await mgr.handlePrompt({
      projectId, conversationId, agent: 'claude-code',
      model: 'claude-sonnet-4-6', profileId: 'claude-code:sonnet-4.6',
      text: 'hello',
    });
    await mgr.steerSession(sid, 'send the tests', undefined, { voiceCall: true });
    await wait();
    expect(made[0]!.steered).toHaveLength(1);
    expect(made[0]!.steered[0]).toContain(VOICE_CALL_FRAME);
    expect(made[0]!.steered[0]).toContain('send the tests');
    const steer = listEventsForConversation(db, conversationId).find((e) => e.type === 'steer')!;
    expect((steer.payload as { text: string }).text).toBe('send the tests');
    expect((steer.payload as { text: string }).text).not.toContain('Voice call:');
  });

  it('does not add the frame on a typed steer', async () => {
    const { db, projectId, conversationId } = boot();
    const made: InjectableCaptureAdapter[] = [];
    registry.register('claude-code', () => {
      const a = new InjectableCaptureAdapter();
      made.push(a);
      return a;
    });
    const mgr = new SessionManager({ broadcast: () => {} });
    const sid = await mgr.handlePrompt({
      projectId, conversationId, agent: 'claude-code',
      model: 'claude-sonnet-4-6', profileId: 'claude-code:sonnet-4.6',
      text: 'hello',
    });
    await mgr.steerSession(sid, 'send the tests');
    await wait();
    expect(made[0]!.steered).toEqual([expect.stringMatching(/^\*\*Current Bearer .*\n\nsend the tests$/)]);
    const steer = listEventsForConversation(db, conversationId).find((e) => e.type === 'steer')!;
    expect((steer.payload as { text: string }).text).toBe('send the tests');
  });

  it('joins the voice frame with an existing adapterPrefix on a queued follow-up', async () => {
    const { projectId, conversationId } = boot();
    registry.register('claude-code', () => new InjectableCaptureAdapter());
    const mgr = new SessionManager({ broadcast: () => {} });
    const sid = await mgr.handlePrompt({
      projectId, conversationId, agent: 'claude-code',
      model: 'claude-sonnet-4-6', profileId: 'claude-code:sonnet-4.6',
      text: 'hello',
    });
    const result = await mgr.steerSession(sid, 'queued voice', undefined, {
      intent: 'queue',
      voiceCall: true,
      adapterPrefix: '## Operator rules\nalways worktrees',
    });
    expect(result.mode).toBe('queued');
    const rec = (mgr as unknown as { sessions: Map<string, { steerQueue: Array<{ text: string; adapterPrefix?: string }> }> })
      .sessions.get(sid)!;
    expect(rec.steerQueue.some((q) =>
      q.text === 'queued voice'
      && q.adapterPrefix?.includes('always worktrees')
      && q.adapterPrefix?.includes(VOICE_CALL_FRAME),
    )).toBe(true);
  });
});
