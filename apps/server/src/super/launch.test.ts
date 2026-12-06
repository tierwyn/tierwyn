import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { runMigrations } from '../db/migrate.js';
import { migrations } from '../db/migrations/index.js';
import { createProject } from '../repositories/projects.js';
import { createPendingHost, updateRemoteHost } from '../repositories/remoteHosts.js';
import { ensureDefaultSuper, superClaudeDir, superWorkspaceDir, upsertGrant } from '../repositories/super.js';
import { SuperError } from './errors.js';
import { prepareSuperLaunch } from './launch.js';
import type { SuperBridge } from './bridge.js';

function fakeBridge(runDir: string): SuperBridge {
  return {
    proxySock: join(runDir, 'proxy.sock'),
    hubSock: join(runDir, 'hub.sock'),
    runDir,
    close: vi.fn(async () => {}),
  };
}

describe('prepareSuperLaunch', () => {
  let db: Database.Database;
  let dataDir: string;

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    runMigrations(db, migrations);
    dataDir = mkdtempSync(join(tmpdir(), 'tierwyn-super-launch-'));
  });

  afterEach(() => {
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('throws super_sandbox_unavailable when bwrap is missing', async () => {
    const superAgent = ensureDefaultSuper(db, dataDir);
    await expect(prepareSuperLaunch(db, {
      superId: superAgent.id, sessionId: 's1', hubPort: 8788, dataDir,
    }, {
      bwrapAvailable: () => false,
      bwrapNetAvailable: () => true,
      startBridge: async () => fakeBridge(dataDir),
    })).rejects.toMatchObject({ code: 'super_sandbox_unavailable' });
  });

  it('throws super_netns_unavailable when bwrap netns is missing', async () => {
    const superAgent = ensureDefaultSuper(db, dataDir);
    await expect(prepareSuperLaunch(db, {
      superId: superAgent.id, sessionId: 's1', hubPort: 8788, dataDir,
    }, {
      bwrapAvailable: () => true,
      bwrapNetAvailable: () => false,
      startBridge: async () => fakeBridge(dataDir),
    })).rejects.toMatchObject({ code: 'super_netns_unavailable' });
  });

  it('throws super_bridge_failed when startBridge throws', async () => {
    const superAgent = ensureDefaultSuper(db, dataDir);
    await expect(prepareSuperLaunch(db, {
      superId: superAgent.id, sessionId: 's1', hubPort: 8788, dataDir,
    }, {
      bwrapAvailable: () => true,
      bwrapNetAvailable: () => true,
      startBridge: async () => { throw new Error('listen'); },
    })).rejects.toMatchObject({ code: 'super_bridge_failed' });
  });

  it('builds hub-only ro binds, workspace, and extraHosts from ANTHROPIC_BASE_URL', async () => {
    const superAgent = ensureDefaultSuper(db, dataDir);
    const hubRoot = join(dataDir, 'hub-proj');
    mkdirSync(hubRoot, { recursive: true });
    writeFileSync(join(hubRoot, '.env'), 'x=1');
    const hub = createProject(db, { name: 'Hub', rootPath: hubRoot });
    upsertGrant(db, superAgent.id, hub.id, 'observe');

    const host = createPendingHost(db, 'box', 'tok', Date.now() + 60_000);
    updateRemoteHost(db, host.id, { superAccess: true });
    const remote = createProject(db, { name: 'Remote', rootPath: '/remote', remoteHostId: host.id });
    upsertGrant(db, superAgent.id, remote.id, 'observe');

    const startBridge = vi.fn(async () => fakeBridge(join(dataDir, 'br')));
    const { launch } = await prepareSuperLaunch(db, {
      superId: superAgent.id,
      sessionId: 's1',
      hubPort: 8788,
      dataDir,
      childEnv: { ANTHROPIC_BASE_URL: 'https://gw.example.com/v1' },
    }, {
      bwrapAvailable: () => true,
      bwrapNetAvailable: () => true,
      startBridge,
    });

    expect(launch.spec.workspace).toBe(superWorkspaceDir(dataDir, superAgent.id));
    expect(launch.spec.dummyClaude).toBe(superClaudeDir(dataDir, superAgent.id));
    expect(existsSync(launch.spec.dummyClaude)).toBe(true);
    expect(existsSync(join(launch.spec.workspace, '.claude'))).toBe(false);
    expect(launch.spec.roProjects).toHaveLength(1);
    expect(launch.spec.roProjects[0]!.root).toBe(hubRoot);
    expect(launch.spec.roProjects[0]!.maskedFiles).toContain(join(hubRoot, '.env'));
    expect(launch.hubPort).toBe(8788);
    expect(startBridge).toHaveBeenCalledWith(
      expect.objectContaining({ extraHosts: ['gw.example.com'], hubPort: 8788, sessionId: 's1' }),
    );
  });

  it('resolves a symlinked grant root before collecting masks (N1)', async () => {
    const superAgent = ensureDefaultSuper(db, dataDir);
    const parent = join(dataDir, 'n1');
    mkdirSync(parent);
    const real = join(parent, 'real');
    const link = join(parent, 'link');
    mkdirSync(real);
    writeFileSync(join(real, '.env'), 'TOPSECRET');
    symlinkSync(real, link);
    const hub = createProject(db, { name: 'Linked', rootPath: link });
    upsertGrant(db, superAgent.id, hub.id, 'observe');

    const { launch } = await prepareSuperLaunch(db, {
      superId: superAgent.id, sessionId: 's1', hubPort: 8788, dataDir,
    }, {
      bwrapAvailable: () => true,
      bwrapNetAvailable: () => true,
      startBridge: async () => fakeBridge(join(dataDir, 'br')),
    });

    const resolved = realpathSync(link);
    expect(launch.spec.roProjects).toHaveLength(1);
    expect(launch.spec.roProjects[0]!.root).toBe(resolved);
    expect(launch.spec.roProjects[0]!.maskedFiles).toContain(join(resolved, '.env'));
    expect(launch.spec.roProjects[0]!.maskedFiles).not.toContain(join(link, '.env'));
  });

  it('does not throw when workspace .claude is a regular file (M-new-1)', async () => {
    const superAgent = ensureDefaultSuper(db, dataDir);
    const workspace = superWorkspaceDir(dataDir, superAgent.id);
    writeFileSync(join(workspace, '.claude'), 'not-a-dir');
    const { launch } = await prepareSuperLaunch(db, {
      superId: superAgent.id, sessionId: 's1', hubPort: 8788, dataDir,
    }, {
      bwrapAvailable: () => true,
      bwrapNetAvailable: () => true,
      startBridge: async () => fakeBridge(join(dataDir, 'br')),
    });
    expect(launch.spec.dummyClaude).toBe(superClaudeDir(dataDir, superAgent.id));
    expect(existsSync(launch.spec.dummyClaude)).toBe(true);
    expect(existsSync(join(workspace, '.claude'))).toBe(true);
  });

  it('does not throw when workspace .claude is a dangling symlink (M-new-1)', async () => {
    const superAgent = ensureDefaultSuper(db, dataDir);
    const workspace = superWorkspaceDir(dataDir, superAgent.id);
    symlinkSync(join(workspace, 'missing-target'), join(workspace, '.claude'));
    const { launch } = await prepareSuperLaunch(db, {
      superId: superAgent.id, sessionId: 's1', hubPort: 8788, dataDir,
    }, {
      bwrapAvailable: () => true,
      bwrapNetAvailable: () => true,
      startBridge: async () => fakeBridge(join(dataDir, 'br')),
    });
    expect(launch.spec.dummyClaude).toBe(superClaudeDir(dataDir, superAgent.id));
    expect(existsSync(launch.spec.dummyClaude)).toBe(true);
  });
});
