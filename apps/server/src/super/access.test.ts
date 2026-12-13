import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { runMigrations } from '../db/migrate.js';
import { migrations } from '../db/migrations/index.js';
import { createProject } from '../repositories/projects.js';
import { createIsolatedProject } from '../repositories/isolated.js';
import { createPendingHost, getRemoteHost, updateRemoteHost } from '../repositories/remoteHosts.js';
import { ensureDefaultSuper, upsertGrant } from '../repositories/super.js';
import { SuperError } from './errors.js';
import { grantedProjects, requireGrant, exposureRows, grantFingerprint } from './access.js';

function fresh() {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db, migrations);
  return db;
}

describe('super access', () => {
  let db: Database.Database;
  let dataDir: string;

  beforeEach(() => {
    db = fresh();
    dataDir = mkdtempSync(join(tmpdir(), 'tierwyn-super-acc-'));
  });

  afterEach(() => {
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('observe grant does not satisfy request, and requireGrant throws insufficient_level', () => {
    const superAgent = ensureDefaultSuper(db, dataDir);
    const proj = createProject(db, { name: 'Hub', rootPath: '/hub' });
    upsertGrant(db, superAgent.id, proj.id, 'observe');
    expect(grantedProjects(db, superAgent.id, 'request')).toEqual([]);
    expect(grantedProjects(db, superAgent.id, 'observe')).toHaveLength(1);
    try {
      requireGrant(db, superAgent.id, proj.id, 'request');
      expect.fail('expected SuperError');
    } catch (e) {
      expect(e).toBeInstanceOf(SuperError);
      expect((e as SuperError).code).toBe('insufficient_level');
    }
  });

  it('remote project with host opt-in off is excluded and blocked in exposureRows', () => {
    const superAgent = ensureDefaultSuper(db, dataDir);
    const host = createPendingHost(db, 'box', 'tok', Date.now() + 60_000);
    expect(getRemoteHost(db, host.id)?.superAccess).toBe(false);
    const remote = createProject(db, { name: 'Remote', rootPath: '/r', remoteHostId: host.id });
    upsertGrant(db, superAgent.id, remote.id, 'observe');

    expect(grantedProjects(db, superAgent.id)).toEqual([]);
    const rows = exposureRows(db, superAgent.id, (id) => id === host.id ? 'box' : null);
    const row = rows.find((r) => r.projectId === remote.id);
    expect(row).toMatchObject({
      projectName: 'Remote',
      hostId: host.id,
      hostName: 'box',
      level: 'observe',
      hostOptIn: false,
      blocked: 'host_opt_in',
    });

    updateRemoteHost(db, host.id, { superAccess: true });
    const included = grantedProjects(db, superAgent.id);
    expect(included).toHaveLength(1);
    expect(included[0]!.project.id).toBe(remote.id);
    const after = exposureRows(db, superAgent.id, (id) => id === host.id ? 'box' : null)
      .find((r) => r.projectId === remote.id);
    expect(after?.blocked).toBeNull();
    expect(after?.hostOptIn).toBe(true);
  });

  it('isolated projects never appear in exposureRows and cannot be granted to a Super', () => {
    const superAgent = ensureDefaultSuper(db, dataDir);
    const hub = createProject(db, { name: 'Hub', rootPath: '/hub' });
    const iso = createIsolatedProject(db, dataDir, { name: 'Iso' });

    const rows = exposureRows(db, superAgent.id, () => null);
    expect(rows.find((r) => r.projectId === iso.id)).toBeUndefined();
    expect(rows.find((r) => r.projectId === hub.id)).toBeTruthy();

    try {
      upsertGrant(db, superAgent.id, iso.id, 'observe');
      expect.fail('expected SuperError');
    } catch (e) {
      expect(e).toBeInstanceOf(SuperError);
      expect((e as SuperError).code).toMatch(/system_project|isolated_project/);
    }
    expect(grantedProjects(db, superAgent.id)).toEqual([]);
  });

  it('grantFingerprint changes on mask, level, or opt-in and is stable otherwise', () => {
    const superAgent = ensureDefaultSuper(db, dataDir);
    const host = createPendingHost(db, 'box', 'tok', Date.now() + 60_000);
    const hub = createProject(db, { name: 'Hub', rootPath: '/h' });
    const remote = createProject(db, { name: 'Remote', rootPath: '/r', remoteHostId: host.id });
    upsertGrant(db, superAgent.id, hub.id, 'observe');
    upsertGrant(db, superAgent.id, remote.id, 'observe');
    const masks = ['*.env'];
    const a = grantFingerprint(db, superAgent.id, masks);
    expect(grantFingerprint(db, superAgent.id, masks)).toBe(a);

    const b = grantFingerprint(db, superAgent.id, ['*.pem']);
    expect(b).not.toBe(a);

    upsertGrant(db, superAgent.id, hub.id, 'request');
    const c = grantFingerprint(db, superAgent.id, masks);
    expect(c).not.toBe(a);

    updateRemoteHost(db, host.id, { superAccess: true });
    const d = grantFingerprint(db, superAgent.id, masks);
    expect(d).not.toBe(c);
    expect(grantFingerprint(db, superAgent.id, masks)).toBe(d);
  });
});
