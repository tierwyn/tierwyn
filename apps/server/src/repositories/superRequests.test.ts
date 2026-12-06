import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { runMigrations } from '../db/migrate.js';
import { migrations } from '../db/migrations/index.js';
import { ensureDefaultSuper } from './super.js';
import { createProject } from './projects.js';
import {
  createCard,
  getCard,
  listCards,
  listRequests,
  updateRequestDraft,
  transitionRequest,
  stampDispatched,
  markSteppedIn,
  countSelfProposedSince,
  getRequest,
  type WorkRequestDraft,
} from './superRequests.js';

function fresh() {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db, migrations);
  return db;
}

function draft(over: Partial<WorkRequestDraft> & { projectId: string }): WorkRequestDraft {
  return {
    projectId: over.projectId,
    mode: over.mode ?? 'new',
    targetConversationId: over.targetConversationId,
    goal: over.goal ?? 'fix the flaky login test',
    intentQuote: over.intentQuote ?? 'please fix the flaky login test in Alpha',
    pointers: over.pointers ?? [],
    templateName: over.templateName,
    profileId: over.profileId ?? 'claude-code:sonnet',
    designation: over.designation,
    delegation: over.delegation ?? false,
    rationale: over.rationale ?? 'operator asked',
  };
}

describe('superRequests repository', () => {
  let db: Database.Database;
  let dataDir: string;
  let superId: string;
  let projectA: string;
  let projectB: string;

  beforeEach(() => {
    db = fresh();
    dataDir = mkdtempSync(join(tmpdir(), 'tierwyn-super-req-'));
    const superAgent = ensureDefaultSuper(db, dataDir);
    superId = superAgent.id;
    projectA = createProject(db, { name: 'Alpha', rootPath: '/tmp/alpha' }).id;
    projectB = createProject(db, { name: 'Beta', rootPath: '/tmp/beta' }).id;
  });

  afterEach(() => {
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('createCard with 2 drafts creates 1 card + 2 proposed requests atomically', () => {
    const card = createCard(db, {
      superId,
      conversationId: 'conv-super',
      origin: 'operator_asked',
      ttlMs: 24 * 60 * 60 * 1000,
      drafts: [draft({ projectId: projectA }), draft({ projectId: projectB, goal: 'triage Beta' })],
    });
    expect(card.requests).toHaveLength(2);
    expect(card.status).toBe('proposed');
    expect(card.origin).toBe('operator_asked');
    expect(listCards(db, superId)).toHaveLength(1);
    const reqs = listRequests(db, superId);
    expect(reqs).toHaveLength(2);
    expect(reqs.every((r) => r.status === 'proposed')).toBe(true);
    expect(reqs.map((r) => r.projectId).sort()).toEqual([projectA, projectB].sort());
    expect(getCard(db, card.id)?.id).toBe(card.id);
  });

  it('createCard with a bad draft rolls back both the card and the good draft', () => {
    const good = draft({ projectId: projectA });
    const bad = { ...draft({ projectId: projectB }), mode: 'nope' as 'new' };
    expect(() =>
      createCard(db, {
        superId,
        conversationId: 'conv-super',
        origin: 'operator_asked',
        ttlMs: 86_400_000,
        drafts: [good, bad],
      }),
    ).toThrow();
    expect(listCards(db, superId)).toHaveLength(0);
    expect(listRequests(db, superId)).toHaveLength(0);
  });

  it('transitionRequest from open→settled on a proposed row returns false', () => {
    const card = createCard(db, {
      superId,
      conversationId: 'conv-super',
      origin: 'operator_asked',
      ttlMs: 86_400_000,
      drafts: [draft({ projectId: projectA })],
    });
    const id = card.requests[0]!.id;
    expect(transitionRequest(db, id, ['open'], 'settled')).toBe(false);
    expect(getRequest(db, id)?.status).toBe('proposed');
  });

  it('stampDispatched is a CAS: second stamp on the same open row returns false', () => {
    const card = createCard(db, {
      superId,
      conversationId: 'conv-super',
      origin: 'operator_asked',
      ttlMs: 86_400_000,
      drafts: [draft({ projectId: projectA })],
    });
    const id = card.requests[0]!.id;
    expect(transitionRequest(db, id, ['proposed'], 'open', { decidedAt: 1 })).toBe(true);
    expect(stampDispatched(db, id, 10, 'conv-a')).toBe(true);
    expect(stampDispatched(db, id, 20, 'conv-b')).toBe(false);
    const row = getRequest(db, id)!;
    expect(row.dispatchedAt).toBe(10);
    expect(row.targetConversationId).toBe('conv-a');
    expect(row.status).toBe('open');
  });

  it('updateRequestDraft on an open row throws', () => {
    const card = createCard(db, {
      superId,
      conversationId: 'conv-super',
      origin: 'operator_asked',
      ttlMs: 86_400_000,
      drafts: [draft({ projectId: projectA })],
    });
    const id = card.requests[0]!.id;
    expect(transitionRequest(db, id, ['proposed'], 'open', { decidedAt: Date.now() })).toBe(true);
    expect(() => updateRequestDraft(db, id, { goal: 'changed' })).toThrow();
    expect(getRequest(db, id)?.goal).toBe('fix the flaky login test');
  });

  it('markSteppedIn touches only open and stuck rows', () => {
    const convOpen = 'conv-open';
    const convStuck = 'conv-stuck';
    const convProposed = 'conv-proposed';
    const convSettled = 'conv-settled';
    const card = createCard(db, {
      superId,
      conversationId: 'conv-super',
      origin: 'operator_asked',
      ttlMs: 86_400_000,
      drafts: [
        draft({ projectId: projectA, mode: 'existing', targetConversationId: convOpen }),
        draft({ projectId: projectB, mode: 'existing', targetConversationId: convStuck }),
        draft({ projectId: projectA, mode: 'existing', targetConversationId: convProposed, goal: 'p' }),
        draft({ projectId: projectB, mode: 'existing', targetConversationId: convSettled, goal: 's' }),
      ],
    });
    const [openId, stuckId, proposedId, settledId] = card.requests.map((r) => r.id);
    transitionRequest(db, openId!, ['proposed'], 'open', {
      decidedAt: 1,
      dispatchedAt: 1,
      targetConversationId: convOpen,
    });
    transitionRequest(db, stuckId!, ['proposed'], 'stuck', {
      decidedAt: 1,
      dispatchedAt: 1,
      targetConversationId: convStuck,
    });
    transitionRequest(db, settledId!, ['proposed'], 'settled', {
      decidedAt: 1,
      settledAt: 1,
      targetConversationId: convSettled,
    });
    const touched = markSteppedIn(db, [convOpen, convStuck, convProposed, convSettled]);
    expect(touched.sort()).toEqual([openId, stuckId].sort());
    expect(getRequest(db, openId!)?.operatorSteppedIn).toBe(true);
    expect(getRequest(db, stuckId!)?.operatorSteppedIn).toBe(true);
    expect(getRequest(db, proposedId!)?.operatorSteppedIn).toBe(false);
    expect(getRequest(db, settledId!)?.operatorSteppedIn).toBe(false);
  });

  it('countSelfProposedSince counts cards with origin super_proposed', () => {
    const now = Date.now();
    createCard(db, {
      superId,
      conversationId: 'conv-super',
      origin: 'super_proposed',
      ttlMs: 86_400_000,
      drafts: [draft({ projectId: projectA, intentQuote: '' })],
    });
    createCard(db, {
      superId,
      conversationId: 'conv-super',
      origin: 'operator_asked',
      ttlMs: 86_400_000,
      drafts: [draft({ projectId: projectB })],
    });
    expect(countSelfProposedSince(db, superId, now - 60_000)).toBe(1);
    expect(countSelfProposedSince(db, superId, now + 60_000)).toBe(0);
  });
});
