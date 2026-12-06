import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { SUPER_DIGEST_DECISIONS, SUPER_STATE_MAX_BYTES } from '@tierwyn/shared';
import { runMigrations } from '../db/migrate.js';
import { migrations } from '../db/migrations/index.js';
import { seedDefaultSettings, seedCatalogue } from '../db/seed.js';
import { createProject } from '../repositories/projects.js';
import { createConversation } from '../repositories/conversations.js';
import { ensureDefaultSuper, superWorkspaceDir, upsertGrant } from '../repositories/super.js';
import { createCard, recordDecision, transitionRequest } from '../repositories/superRequests.js';
import { issueSpawnToken, revokeSpawnTokensForSession, SPAWN_CAPABILITIES } from '../spawn/tokens.js';
import { buildSuperContext } from './context.js';

function insertSession(db: Database.Database, id: string, conversationId: string, updatedAt: number): void {
  db.prepare(
    `INSERT INTO sessions (id, conversation_id, created_at, updated_at)
     VALUES (?, ?, ?, ?)`,
  ).run(id, conversationId, updatedAt, updatedAt);
}

describe('buildSuperContext', () => {
  let db: Database.Database;
  let dataDir: string;
  let tempRoot: string;

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    runMigrations(db, migrations);
    seedDefaultSettings(db);
    seedCatalogue(db);
    dataDir = mkdtempSync(join(tmpdir(), 'tierwyn-super-ctx-data-'));
    tempRoot = mkdtempSync(join(tmpdir(), 'tierwyn-super-ctx-proj-'));
  });

  afterEach(() => {
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(tempRoot, { recursive: true, force: true });
  });

  it('1. injects STATE.md verbatim when under the cap, with no truncation marker', async () => {
    const superAgent = ensureDefaultSuper(db, dataDir)!;
    const inboxId = superAgent.conversationId!;
    const ws = superWorkspaceDir(dataDir, superAgent.id);
    const body = '# Standing intents\n- Watch build health\n- notes/auth.md — auth flow — as of 2026-12-06 abc1234';
    writeFileSync(join(ws, 'STATE.md'), body, 'utf8');

    const ctx = await buildSuperContext({
      db,
      dataDir,
      superAgent,
      conversationId: inboxId,
      excludeSessionId: 'sess-new',
      now: Date.now(),
    });

    expect(ctx).toContain(body);
    expect(ctx).not.toContain('truncated at');
    expect(ctx).toContain('--- STATE.md');
    expect(ctx).toContain('--- END STATE.md ---');
  });

  it('2. truncates STATE.md over 4096 bytes on a clean UTF-8 boundary and appends truncation marker', async () => {
    const superAgent = ensureDefaultSuper(db, dataDir)!;
    const inboxId = superAgent.conversationId!;
    const ws = superWorkspaceDir(dataDir, superAgent.id);
    // 4094 ASCII 'a' bytes + 3-byte '€' (bytes 4094..4096 straddling 4096) + padding to >5000 bytes
    const content = 'a'.repeat(SUPER_STATE_MAX_BYTES - 2) + '€' + 'b'.repeat(1000);
    expect(Buffer.byteLength(content, 'utf8')).toBeGreaterThan(5000);
    writeFileSync(join(ws, 'STATE.md'), content, 'utf8');

    const ctx = await buildSuperContext({
      db,
      dataDir,
      superAgent,
      conversationId: inboxId,
      excludeSessionId: 'sess-new',
      now: Date.now(),
    });

    const match = ctx.match(
      /--- STATE\.md[^\n]*\n([\s\S]*?)\n\[truncated at 4096 bytes: condense STATE\.md this turn\]\n--- END STATE\.md ---/,
    );
    expect(match).not.toBeNull();
    const extracted = match![1]!;
    expect(Buffer.byteLength(extracted, 'utf8')).toBeLessThanOrEqual(SUPER_STATE_MAX_BYTES);
    expect(extracted).toBe('a'.repeat(SUPER_STATE_MAX_BYTES - 2));
    expect(extracted).not.toContain('\uFFFD');
  });

  it('3. refuses STATE.md when it is a symlink to a file outside the workspace', async () => {
    const superAgent = ensureDefaultSuper(db, dataDir)!;
    const inboxId = superAgent.conversationId!;
    const ws = superWorkspaceDir(dataDir, superAgent.id);
    const secretFile = join(tempRoot, 'prod.env');
    writeFileSync(secretFile, 'SUPER_SECRET_KEY=do-not-leak', 'utf8');
    symlinkSync(secretFile, join(ws, 'STATE.md'));

    const ctx = await buildSuperContext({
      db,
      dataDir,
      superAgent,
      conversationId: inboxId,
      excludeSessionId: 'sess-new',
      now: Date.now(),
    });

    expect(ctx).toContain('STATE.md is a symlink; ignored');
    expect(ctx).not.toContain('SUPER_SECRET_KEY');
    expect(ctx).not.toContain('do-not-leak');
  });

  it('4. shows first-session notice without prior session, and lists only granted project changes after watermark', async () => {
    const superAgent = ensureDefaultSuper(db, dataDir)!;
    const inboxId = superAgent.conversationId!;

    const grantedDir = join(tempRoot, 'granted-repo');
    mkdirSync(grantedDir, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: grantedDir });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: grantedDir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: grantedDir });
    writeFileSync(join(grantedDir, 'a.txt'), 'v1\n', 'utf8');
    execFileSync('git', ['add', 'a.txt'], { cwd: grantedDir });
    execFileSync('git', ['commit', '-q', '-m', 'Initial commit'], { cwd: grantedDir });

    const grantedProj = createProject(db, { name: 'GrantedApp', rootPath: grantedDir });
    const ungrantedProj = createProject(db, { name: 'SecretApp', rootPath: join(tempRoot, 'ungranted') });
    upsertGrant(db, superAgent.id, grantedProj.id, 'observe');

    // First session (no prior session)
    const firstCtx = await buildSuperContext({
      db,
      dataDir,
      superAgent,
      conversationId: inboxId,
      excludeSessionId: 'sess-1',
      now: Date.now(),
    });
    expect(firstCtx).toContain('first session');
    expect(firstCtx).toContain('GrantedApp');
    expect(firstCtx).not.toContain('SecretApp');

    // Prior session at T; updates at T + 5000
    const T = Date.now() - 10_000;
    insertSession(db, 'sess-1', inboxId, T);

    const cGranted = createConversation(db, { projectId: grantedProj.id, title: 'Fix billing race' });
    db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(T + 5000, cGranted.id);

    const cUngranted = createConversation(db, { projectId: ungrantedProj.id, title: 'Private roadmap' });
    db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(T + 5000, cUngranted.id);

    db.prepare(
      `INSERT INTO memories (project_id, kind, text, created_at) VALUES (?, 'fact', 'Uses SQLite', ?)`,
    ).run(grantedProj.id, T + 5000);

    const secondCtx = await buildSuperContext({
      db,
      dataDir,
      superAgent,
      conversationId: inboxId,
      excludeSessionId: 'sess-2',
      now: Date.now(),
    });

    expect(secondCtx).not.toContain('(first session: no watermark');
    expect(secondCtx).toContain('Fix billing race');
    expect(secondCtx).toContain('1 new memory');
    expect(secondCtx).toContain('Initial commit');
    expect(secondCtx).not.toContain('SecretApp');
    expect(secondCtx).not.toContain('Private roadmap');
  });

  it('5. lists open requests and exactly 20 newest-first decisions when 25 exist', async () => {
    const superAgent = ensureDefaultSuper(db, dataDir)!;
    const inboxId = superAgent.conversationId!;
    const proj = createProject(db, { name: 'CoreApp', rootPath: tempRoot });
    upsertGrant(db, superAgent.id, proj.id, 'request');

    const card = createCard(db, {
      superId: superAgent.id,
      conversationId: inboxId,
      origin: 'operator_asked',
      ttlMs: 3600_000,
      drafts: [
        {
          projectId: proj.id,
          mode: 'new',
          goal: 'Add rate limiter to API',
          intentQuote: 'add rate limiter',
          pointers: [],
          profileId: 'claude-code:sonnet-4.6',
          delegation: false,
          rationale: 'requested',
        },
        {
          projectId: proj.id,
          mode: 'new',
          goal: 'Already done task',
          intentQuote: 'done',
          pointers: [],
          profileId: 'claude-code:sonnet-4.6',
          delegation: false,
          rationale: 'done',
        },
      ],
    });
    const [reqOpen, reqSettled] = card.requests;
    transitionRequest(db, reqOpen!.id, ['proposed'], 'open', { dispatchedAt: Date.now() - 120_000 });
    transitionRequest(db, reqSettled!.id, ['proposed'], 'settled', { settledAt: Date.now() });

    const baseTs = 1_700_000_000_000;
    for (let i = 1; i <= 25; i++) {
      recordDecision(db, superAgent.id, 'approved', `ref-${String(i).padStart(2, '0')}-xxxx`, { n: i });
      // Set explicit ascending timestamps so #25 is newest and #1 is oldest
      db.prepare(
        `UPDATE super_decisions SET ts = ? WHERE ref_id = ?`,
      ).run(baseTs + i * 1000, `ref-${String(i).padStart(2, '0')}-xxxx`);
    }

    const ctx = await buildSuperContext({
      db,
      dataDir,
      superAgent,
      conversationId: inboxId,
      excludeSessionId: 'sess-new',
      now: Date.now(),
    });

    expect(ctx).toContain('Add rate limiter to API');
    expect(ctx).not.toContain('Already done task');

    const decSection = ctx.split(`Recent decisions (last ${SUPER_DIGEST_DECISIONS}, server record):`)[1]!;
    const decLines = decSection.trim().split('\n').filter((l) => l.startsWith('- '));
    expect(decLines).toHaveLength(SUPER_DIGEST_DECISIONS);
    expect(decLines[0]).toContain('ref-25-x');
    expect(decLines[19]).toContain('ref-06-x');
    expect(decSection).not.toContain('ref-05-x');
    expect(decSection).not.toContain('ref-01-x');
  });

  it('6. redacts a live spawn token appearing in a conversation title', async () => {
    const superAgent = ensureDefaultSuper(db, dataDir)!;
    const inboxId = superAgent.conversationId!;
    const proj = createProject(db, { name: 'LeakApp', rootPath: tempRoot });
    upsertGrant(db, superAgent.id, proj.id, 'observe');

    const T = Date.now() - 10_000;
    insertSession(db, 'sess-prev', inboxId, T);

    const token = issueSpawnToken('other-conv', 'other-sess', SPAWN_CAPABILITIES);
    try {
      const conv = createConversation(db, { projectId: proj.id, title: `Debug with Bearer ${token} now` });
      db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(T + 5000, conv.id);

      const ctx = await buildSuperContext({
        db,
        dataDir,
        superAgent,
        conversationId: inboxId,
        excludeSessionId: 'sess-next',
        now: Date.now(),
      });

      expect(ctx).toContain('Debug with Bearer');
      expect(ctx).not.toContain(token);
    } finally {
      revokeSpawnTokensForSession('other-sess');
    }
  });

  it('handles zero grants and missing project root cleanly', async () => {
    const superAgent = ensureDefaultSuper(db, dataDir)!;
    const inboxId = superAgent.conversationId!;

    const zeroCtx = await buildSuperContext({
      db,
      dataDir,
      superAgent,
      conversationId: inboxId,
      excludeSessionId: 'sess-1',
      now: Date.now(),
    });
    expect(zeroCtx).toContain('(no granted projects)');
    expect(zeroCtx).toContain('(empty: create STATE.md in your workspace)');

    const missingProj = createProject(db, { name: 'GhostApp', rootPath: join(tempRoot, 'does-not-exist') });
    upsertGrant(db, superAgent.id, missingProj.id, 'observe');
    insertSession(db, 'sess-1', inboxId, Date.now() - 5000);

    const missingCtx = await buildSuperContext({
      db,
      dataDir,
      superAgent,
      conversationId: inboxId,
      excludeSessionId: 'sess-2',
      now: Date.now(),
    });
    expect(missingCtx).toContain('GhostApp');
    expect(missingCtx).toContain('(root missing)');
  });

  it('7. computes git deltas asynchronously across multiple granted projects without blocking the event loop (M4)', async () => {
    const superAgent = ensureDefaultSuper(db, dataDir)!;
    const inboxId = superAgent.conversationId!;

    for (const [dirName, projName, commitMsg] of [
      ['repo-a', 'AlphaApp', 'Add alpha feature'],
      ['repo-b', 'BetaApp', 'Fix beta bug'],
    ] as const) {
      const dir = join(tempRoot, dirName);
      mkdirSync(dir, { recursive: true });
      execFileSync('git', ['init', '-q'], { cwd: dir });
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
      writeFileSync(join(dir, 'file.txt'), `${dirName}\n`, 'utf8');
      execFileSync('git', ['add', 'file.txt'], { cwd: dir });
      execFileSync('git', ['commit', '-q', '-m', commitMsg], { cwd: dir });
      const proj = createProject(db, { name: projName, rootPath: dir });
      upsertGrant(db, superAgent.id, proj.id, 'observe');
    }

    const T = Date.now() - 10_000;
    insertSession(db, 'sess-prev', inboxId, T);

    let timerFiredWhilePending = false;
    const ctxPromise = buildSuperContext({
      db,
      dataDir,
      superAgent,
      conversationId: inboxId,
      excludeSessionId: 'sess-next',
      now: Date.now(),
    });
    const timerPromise = new Promise<void>((resolve) => {
      setImmediate(() => {
        timerFiredWhilePending = true;
        resolve();
      });
    });

    const [ctx] = await Promise.all([ctxPromise, timerPromise]);
    expect(timerFiredWhilePending).toBe(true);
    expect(ctx).toContain('AlphaApp');
    expect(ctx).toContain('Add alpha feature');
    expect(ctx).toContain('BetaApp');
    expect(ctx).toContain('Fix beta bug');
  });
});
