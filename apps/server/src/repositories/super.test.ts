import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync, statSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { DEFAULT_SUPER_NAME, SUPER_SETTINGS_DEFAULTS } from '@tierwyn/shared';
import { runMigrations } from '../db/migrate.js';
import { migrations } from '../db/migrations/index.js';
import { createProject, deleteProject } from './projects.js';
import { createPendingHost, updateRemoteHost, getRemoteHost } from './remoteHosts.js';
import { SuperError } from '../super/errors.js';
import {
  ensureDefaultSuper,
  getDefaultSuper,
  updateSuper,
  upsertGrant,
  listGrants,
  revokeAllGrants,
  superWorkspaceDir,
} from './super.js';

function fresh() {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db, migrations);
  return db;
}

describe('super repository', () => {
  let db: Database.Database;
  let dataDir: string;

  beforeEach(() => {
    db = fresh();
    dataDir = mkdtempSync(join(tmpdir(), 'tierwyn-super-'));
  });

  afterEach(() => {
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('ensureDefaultSuper is idempotent and creates one system workspace at 0o700', () => {
    const first = ensureDefaultSuper(db, dataDir);
    const second = ensureDefaultSuper(db, dataDir);
    expect(second.id).toBe(first.id);
    expect(first.name).toBe(DEFAULT_SUPER_NAME);
    expect(first.enabled).toBe(false);
    expect(first.settings).toEqual(SUPER_SETTINGS_DEFAULTS);

    const projects = db.prepare('SELECT id, name, root_path, system FROM projects').all() as {
      id: string; name: string; root_path: string; system: number;
    }[];
    expect(projects).toHaveLength(1);
    expect(projects[0]!.id).toBe(first.projectId);
    expect(projects[0]!.system).toBe(1);
    expect(projects[0]!.root_path).toBe(superWorkspaceDir(dataDir, first.id));
    expect(projects[0]!.root_path).toBe(join(dataDir, 'super', first.id));

    const mode = statSync(projects[0]!.root_path).mode & 0o777;
    expect(mode).toBe(0o700);
  });

  it('upsertGrant twice with different levels leaves one row at the new level', () => {
    const superAgent = ensureDefaultSuper(db, dataDir);
    const proj = createProject(db, { name: 'App', rootPath: '/tmp/app' });
    const a = upsertGrant(db, superAgent.id, proj.id, 'observe');
    const b = upsertGrant(db, superAgent.id, proj.id, 'request');
    expect(b.id).toBe(a.id);
    expect(b.level).toBe('request');
    expect(listGrants(db, superAgent.id)).toHaveLength(1);
    expect(listGrants(db, superAgent.id)[0]!.level).toBe('request');
  });

  it('upsertGrant on a system project throws system_project', () => {
    const superAgent = ensureDefaultSuper(db, dataDir);
    expect(() => upsertGrant(db, superAgent.id, superAgent.projectId, 'observe')).toThrow(SuperError);
    try {
      upsertGrant(db, superAgent.id, superAgent.projectId, 'observe');
    } catch (e) {
      expect((e as SuperError).code).toBe('system_project');
    }
  });

  it('revokeAllGrants returns the deleted count', () => {
    const superAgent = ensureDefaultSuper(db, dataDir);
    const a = createProject(db, { name: 'A', rootPath: '/a' });
    const b = createProject(db, { name: 'B', rootPath: '/b' });
    upsertGrant(db, superAgent.id, a.id, 'observe');
    upsertGrant(db, superAgent.id, b.id, 'request');
    expect(revokeAllGrants(db, superAgent.id)).toBe(2);
    expect(listGrants(db, superAgent.id)).toHaveLength(0);
    expect(revokeAllGrants(db, superAgent.id)).toBe(0);
  });

  it('deleteProject removes the grant for that project', () => {
    const superAgent = ensureDefaultSuper(db, dataDir);
    const proj = createProject(db, { name: 'Gone', rootPath: '/gone' });
    upsertGrant(db, superAgent.id, proj.id, 'observe');
    expect(listGrants(db, superAgent.id)).toHaveLength(1);
    expect(deleteProject(db, proj.id).ok).toBe(true);
    expect(listGrants(db, superAgent.id)).toHaveLength(0);
  });

  it('updateRemoteHost superAccess round-trips', () => {
    const host = createPendingHost(db, 'box', 'h', Date.now() + 60_000);
    expect(getRemoteHost(db, host.id)?.superAccess).toBe(false);
    const patched = updateRemoteHost(db, host.id, { superAccess: true });
    expect(patched?.superAccess).toBe(true);
    expect(getRemoteHost(db, host.id)?.superAccess).toBe(true);
  });

  it('updateSuper rejects an empty name', () => {
    const superAgent = ensureDefaultSuper(db, dataDir);
    expect(() => updateSuper(db, superAgent.id, { name: '' })).toThrow(SuperError);
  });

  it('getDefaultSuper returns the ensured row', () => {
    expect(getDefaultSuper(db)).toBeUndefined();
    const created = ensureDefaultSuper(db, dataDir);
    expect(getDefaultSuper(db)?.id).toBe(created.id);
  });
});
