import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { ISOLATION_DEFAULTS } from '@tierwyn/shared';
import { runMigrations } from '../db/migrate.js';
import { migrations } from '../db/migrations/index.js';
import { createProject } from './projects.js';
import { createPendingHost } from './remoteHosts.js';
import { createConversation } from './conversations.js';
import { saveMemory, searchVisibleMemories } from './memories.js';
import {
  createIsolatedProject,
  isolatedHomeDir,
  isolatedSpaceDir,
  listGrants,
  setGrants,
  wipeAssistantMemories,
} from './isolated.js';
import { ensureSpace, spaceUsage, wipeSpaceContents, removeSpaceAndHome } from '../isolated/space.js';
import { wipeIsolatedHome } from '../sandbox/bwrap.js';

function fresh() {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db, migrations);
  return db;
}

describe('isolated repository', () => {
  let db: Database.Database;
  let dataDir: string;

  beforeEach(() => {
    db = fresh();
    dataDir = mkdtempSync(join(tmpdir(), 'tierwyn-iso-'));
  });

  afterEach(() => {
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('createIsolatedProject assigns <dataDir>/isolated/<id>, default isolation, and an inbox conversation', () => {
    const p = createIsolatedProject(db, dataDir, { name: 'Research' });
    expect(p.kind).toBe('isolated');
    expect(p.rootPath).toBe(isolatedSpaceDir(dataDir, p.id));
    expect(p.assistantConversationId).toBeTruthy();
    expect(p.isolation).toEqual(expect.objectContaining({
      network: ISOLATION_DEFAULTS.network,
      masks: ISOLATION_DEFAULTS.masks,
      enabled: true,
      idleResetMinutes: 60,
    }));
    expect(isolatedHomeDir(dataDir, p.id, 'pi')).toBe(join(dataDir, 'isolated-home', p.id, 'pi'));
  });

  it('distinct agent types in one assistant get distinct dummy homes; wiping B does not delete A session files', () => {
    const p = createIsolatedProject(db, dataDir, { name: 'Research' });
    const homeClaude = isolatedHomeDir(dataDir, p.id, 'claude-code');
    const homeCodex = isolatedHomeDir(dataDir, p.id, 'codex');
    expect(homeClaude).not.toBe(homeCodex);
    mkdirSync(join(homeClaude, '.claude', 'projects'), { recursive: true });
    writeFileSync(join(homeClaude, '.claude', 'projects', 'a1.jsonl'), 'keep-claude');
    mkdirSync(join(homeCodex, '.codex', 'sessions'), { recursive: true });
    writeFileSync(join(homeCodex, '.codex', 'sessions', 'b1.jsonl'), 'codex-session');
    wipeIsolatedHome(homeCodex, 'codex', { preserveSession: false });
    expect(readFileSync(join(homeClaude, '.claude', 'projects', 'a1.jsonl'), 'utf8')).toBe('keep-claude');
  });

  it('setGrants rejects isolated, system, remote, and self; a grant never adds the target to memory recall', () => {
    const asst = createIsolatedProject(db, dataDir, { name: 'Research' });
    const otherIso = createIsolatedProject(db, dataDir, { name: 'Other' });
    const hub = createProject(db, { name: 'HubCode', rootPath: '/hub' });
    db.prepare(
      "INSERT INTO projects (id, name, root_path, created_at, system) VALUES ('sys-1','Sys','/sys',?,1)",
    ).run(Date.now());
    const host = createPendingHost(db, 'box', 'tok', Date.now() + 60_000);
    const remote = createProject(db, { name: 'Remote', rootPath: '/r', remoteHostId: host.id });

    expect(() => setGrants(db, asst.id, [otherIso.id])).toThrow(/bad_grant_target/);
    expect(() => setGrants(db, asst.id, ['sys-1'])).toThrow(/bad_grant_target/);
    expect(() => setGrants(db, asst.id, [remote.id])).toThrow(/bad_grant_target/);
    expect(() => setGrants(db, asst.id, [asst.id])).toThrow(/bad_grant_target/);

    const grants = setGrants(db, asst.id, [hub.id]);
    expect(grants).toHaveLength(1);
    expect(grants[0]!.targetProjectId).toBe(hub.id);
    expect(listGrants(db, asst.id)).toHaveLength(1);

    const asstConv = createConversation(db, { projectId: asst.id, title: 'A' });
    saveMemory(db, {
      projectId: asst.id,
      kind: 'fact',
      text: 'assistant pineapple notebook lives here only',
      agent: null,
      conversationId: asstConv.id,
      now: Date.now(),
    });
    const hubConv = createConversation(db, { projectId: hub.id, title: 'H' });
    saveMemory(db, {
      projectId: hub.id,
      kind: 'fact',
      text: 'hub watermelon secret from the granted project',
      agent: null,
      conversationId: hubConv.id,
      now: Date.now(),
    });

    const own = searchVisibleMemories(db, asst.id, ['pineapple'], 10);
    expect(own.map((r) => r.text).join(' ')).toMatch(/pineapple/);
    expect(own.map((r) => r.text).join(' ')).not.toMatch(/watermelon/);

    const leaked = searchVisibleMemories(db, asst.id, ['watermelon'], 10);
    expect(leaked).toEqual([]);
  });

  it('wipeAssistantMemories deletes only that project\'s rows', () => {
    const asst = createIsolatedProject(db, dataDir, { name: 'Research' });
    const hub = createProject(db, { name: 'Hub', rootPath: '/hub' });
    const aConv = createConversation(db, { projectId: asst.id, title: 'A' });
    const hConv = createConversation(db, { projectId: hub.id, title: 'H' });
    saveMemory(db, { projectId: asst.id, kind: 'fact', text: 'assistant zebra fact', agent: null, conversationId: aConv.id, now: Date.now() });
    saveMemory(db, { projectId: hub.id, kind: 'fact', text: 'hub zebra fact stays', agent: null, conversationId: hConv.id, now: Date.now() });
    expect(wipeAssistantMemories(db, asst.id)).toBe(1);
    expect(searchVisibleMemories(db, asst.id, ['zebra'], 10)).toEqual([]);
    expect(searchVisibleMemories(db, hub.id, ['zebra'], 10)).toHaveLength(1);
  });
});

describe('isolated space lifecycle', () => {
  let dataDir: string;
  const id = '11111111-1111-4111-8111-111111111111';

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'tierwyn-iso-sp-'));
  });

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('ensureSpace git-inits 0700; wipeSpaceContents removes .git then re-inits; removeSpaceAndHome deletes both trees', () => {
    const space = ensureSpace(dataDir, id);
    expect(space).toBe(join(dataDir, 'isolated', id));
    expect(existsSync(join(space, '.git'))).toBe(true);
    writeFileSync(join(space, 'notes.md'), 'x');
    mkdirSync(join(space, '.git', 'objects'), { recursive: true });
    writeFileSync(join(space, '.git', 'objects', 'planted'), 'committed-blob');
    mkdirSync(join(dataDir, 'isolated-home', id, 'pi'), { recursive: true });
    writeFileSync(join(dataDir, 'isolated-home', id, 'pi', 'marker'), 'y');

    const usage = spaceUsage(space);
    expect(usage.files).toBeGreaterThan(0);
    expect(usage.bytes).toBeGreaterThan(0);

    wipeSpaceContents(space);
    expect(existsSync(join(space, '.git'))).toBe(true);
    expect(existsSync(join(space, 'notes.md'))).toBe(false);
    expect(existsSync(join(space, '.git', 'objects', 'planted'))).toBe(false);

    removeSpaceAndHome(dataDir, id);
    expect(existsSync(space)).toBe(false);
    expect(existsSync(join(dataDir, 'isolated-home', id))).toBe(false);
  });
});
