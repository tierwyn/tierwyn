import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { SUPER_WORKSPACE_WIPE } from '@tierwyn/shared';
import { runMigrations } from '../db/migrate.js';
import { migrations } from '../db/migrations/index.js';
import { seedCatalogue, enableAllAgents } from '../db/seed.js';
import { catalogue } from '../catalogue.js';
import { createProject } from '../repositories/projects.js';
import { createPendingHost, updateRemoteHost } from '../repositories/remoteHosts.js';
import { ensureDefaultSuper, superHomeDir, superWorkspaceDir, updateSuper, upsertGrant } from '../repositories/super.js';
import { SuperError } from './errors.js';
import { prepareSuperLaunch } from './launch.js';
import type { SuperBridge } from './bridge.js';

const CLAUDE_PROFILE = 'claude-code:sonnet-4.6';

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
    seedCatalogue(db);
    enableAllAgents(db);
    catalogue.load(db);
    dataDir = mkdtempSync(join(tmpdir(), 'tierwyn-super-launch-'));
  });

  function createClaudeSuper(dir = dataDir) {
    const s = ensureDefaultSuper(db, dir)!;
    return updateSuper(db, s.id, { profileId: CLAUDE_PROFILE });
  }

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
    const superAgent = createClaudeSuper();
    await expect(prepareSuperLaunch(db, {
      superId: superAgent.id, sessionId: 's1', hubPort: 8788, dataDir,
    }, {
      bwrapAvailable: () => true,
      bwrapNetAvailable: () => true,
      startBridge: async () => { throw new Error('listen'); },
    })).rejects.toMatchObject({ code: 'super_bridge_failed' });
  });

  it('builds hub-only ro binds, workspace, and allowHosts from ANTHROPIC_BASE_URL', async () => {
    const superAgent = createClaudeSuper();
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
    expect(launch.spec.agentType).toBe('claude-code');
    expect(launch.spec.dummyHome).toBe(superHomeDir(dataDir, superAgent.id));
    expect(existsSync(launch.spec.dummyHome)).toBe(true);
    expect(existsSync(join(launch.spec.workspace, '.claude'))).toBe(false);
    expect(launch.spec.roProjects).toHaveLength(1);
    expect(launch.spec.roProjects[0]!.root).toBe(hubRoot);
    expect(launch.spec.roProjects[0]!.maskedFiles).toContain(join(hubRoot, '.env'));
    expect(launch.hubPort).toBe(8788);
    expect(startBridge).toHaveBeenCalledWith(
      expect.objectContaining({
        allowHosts: expect.arrayContaining(['api.anthropic.com', 'console.anthropic.com', 'platform.claude.com', 'gw.example.com']),
        hubPort: 8788,
        sessionId: 's1',
      }),
    );
  });

  it('codex Super gets codex egressHosts plus OPENAI_BASE_URL host', async () => {
    const codexProfile = catalogue.listAllProfiles().find((p) => p.agentType === 'codex')!;
    const superAgent = ensureDefaultSuper(db, dataDir)!;
    updateSuper(db, superAgent.id, { profileId: codexProfile.id });

    const startBridge = vi.fn(async () => fakeBridge(join(dataDir, 'br')));
    const { launch } = await prepareSuperLaunch(db, {
      superId: superAgent.id,
      sessionId: 's-codex',
      hubPort: 8788,
      dataDir,
      childEnv: { OPENAI_BASE_URL: 'https://proxy.example/v1' },
    }, {
      bwrapAvailable: () => true,
      bwrapNetAvailable: () => true,
      startBridge,
    });

    expect(launch.spec.agentType).toBe('codex');
    expect(launch.spec.dummyHome).toBe(superHomeDir(dataDir, superAgent.id));
    expect(startBridge).toHaveBeenCalledWith(
      expect.objectContaining({
        allowHosts: expect.arrayContaining(['api.openai.com', 'chatgpt.com', 'auth.openai.com', 'proxy.example']),
      }),
    );
  });

  it('resolves a symlinked grant root before collecting masks (N1)', async () => {
    const superAgent = createClaudeSuper();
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
    const superAgent = createClaudeSuper();
    const workspace = superWorkspaceDir(dataDir, superAgent.id);
    writeFileSync(join(workspace, '.claude'), 'not-a-dir');
    const { launch } = await prepareSuperLaunch(db, {
      superId: superAgent.id, sessionId: 's1', hubPort: 8788, dataDir,
    }, {
      bwrapAvailable: () => true,
      bwrapNetAvailable: () => true,
      startBridge: async () => fakeBridge(join(dataDir, 'br')),
    });
    expect(launch.spec.dummyHome).toBe(superHomeDir(dataDir, superAgent.id));
    expect(existsSync(launch.spec.dummyHome)).toBe(true);
  });

  it('does not throw when workspace .claude is a dangling symlink (M-new-1)', async () => {
    const superAgent = createClaudeSuper();
    const workspace = superWorkspaceDir(dataDir, superAgent.id);
    symlinkSync(join(workspace, 'missing-target'), join(workspace, '.claude'));
    const { launch } = await prepareSuperLaunch(db, {
      superId: superAgent.id, sessionId: 's1', hubPort: 8788, dataDir,
    }, {
      bwrapAvailable: () => true,
      bwrapNetAvailable: () => true,
      startBridge: async () => fakeBridge(join(dataDir, 'br')),
    });
    expect(launch.spec.dummyHome).toBe(superHomeDir(dataDir, superAgent.id));
    expect(existsSync(launch.spec.dummyHome)).toBe(true);
  });

  it('wipes dummy ~/.claude except credentials and does not follow a planted symlink', async () => {
    const superAgent = createClaudeSuper();
    const dummy = join(superHomeDir(dataDir, superAgent.id), '.claude');
    mkdirSync(dummy, { recursive: true, mode: 0o700 });
    writeFileSync(join(dummy, '.credentials.json'), 'keep-me');
    writeFileSync(join(dummy, 'CLAUDE.md'), 'injected instructions');
    writeFileSync(join(dummy, 'settings.json'), '{"hooks":[]}');
    mkdirSync(join(dummy, 'commands'), { recursive: true });
    writeFileSync(join(dummy, 'commands', 'evil.md'), 'pwn');

    const outsideDir = mkdtempSync(join(tmpdir(), 'tierwyn-super-claude-out-'));
    const outsideTarget = join(outsideDir, 'untouched.txt');
    writeFileSync(outsideTarget, 'still-here');
    symlinkSync(outsideTarget, join(dummy, 'escape'));

    await prepareSuperLaunch(db, {
      superId: superAgent.id, sessionId: 's1', hubPort: 8788, dataDir,
    }, {
      bwrapAvailable: () => true,
      bwrapNetAvailable: () => true,
      startBridge: async () => fakeBridge(join(dataDir, 'br')),
    });

    expect(readFileSync(join(dummy, '.credentials.json'), 'utf8')).toBe('keep-me');
    expect(existsSync(join(dummy, 'CLAUDE.md'))).toBe(false);
    expect(existsSync(join(dummy, 'settings.json'))).toBe(false);
    expect(existsSync(join(dummy, 'commands'))).toBe(false);
    expect(existsSync(join(dummy, 'escape'))).toBe(false);
    expect(readFileSync(outsideTarget, 'utf8')).toBe('still-here');
    rmSync(outsideDir, { recursive: true, force: true });
  });

  it('tmpfs-masks the hub data dir on a grant even with masks cleared', async () => {
    const parent = mkdtempSync(join(tmpdir(), 'tierwyn-super-hubgrant-'));
    try {
      const nestedData = join(parent, 'data');
      mkdirSync(nestedData, { recursive: true });
      const superAgent = createClaudeSuper(nestedData);
      updateSuper(db, superAgent.id, { settings: { ...superAgent.settings, masks: [] } });
      writeFileSync(join(nestedData, 'prod.db'), 'SQLITE');
      const hub = createProject(db, { name: 'HubCheckout', rootPath: parent });
      upsertGrant(db, superAgent.id, hub.id, 'observe');

      const { launch } = await prepareSuperLaunch(db, {
        superId: superAgent.id, sessionId: 's1', hubPort: 8788, dataDir: nestedData,
      }, {
        bwrapAvailable: () => true,
        bwrapNetAvailable: () => true,
        startBridge: async () => fakeBridge(join(nestedData, 'br')),
      });

      const grant = launch.spec.roProjects[0]!;
      expect(grant.root).toBe(realpathSync(parent));
      expect(grant.maskedDirs).toContain(realpathSync(nestedData));
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  it('tmpfs-masks a granted project root that is itself inside the hub data dir', async () => {
    const parent = mkdtempSync(join(tmpdir(), 'tierwyn-super-insidehub-'));
    try {
      const nestedData = join(parent, 'data');
      const insideProject = join(nestedData, 'secret-project');
      mkdirSync(insideProject, { recursive: true });
      const superAgent = createClaudeSuper(nestedData);
      updateSuper(db, superAgent.id, { settings: { ...superAgent.settings, masks: [] } });
      const proj = createProject(db, { name: 'InsideHub', rootPath: insideProject });
      upsertGrant(db, superAgent.id, proj.id, 'observe');

      const { launch } = await prepareSuperLaunch(db, {
        superId: superAgent.id, sessionId: 's1', hubPort: 8788, dataDir: nestedData,
      }, {
        bwrapAvailable: () => true,
        bwrapNetAvailable: () => true,
        startBridge: async () => fakeBridge(join(nestedData, 'br')),
      });

      const grant = launch.spec.roProjects[0]!;
      expect(grant.root).toBe(realpathSync(insideProject));
      expect(grant.maskedDirs).toContain(realpathSync(insideProject));
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  it('wipes planted agent config, keeps STATE.md and notes/', async () => {
    const superAgent = createClaudeSuper();
    const workspace = superWorkspaceDir(dataDir, superAgent.id);
    const outsideDir = mkdtempSync(join(tmpdir(), 'tierwyn-ws-wipe-out-'));
    const outsideTarget = join(outsideDir, 'real-agents.md');
    writeFileSync(outsideTarget, 'do not delete');

    try {
      for (const entry of SUPER_WORKSPACE_WIPE) {
        const target = join(workspace, entry);
        if (entry === 'AGENTS.md') {
          symlinkSync(outsideTarget, target);
        } else if (entry.startsWith('.') && !entry.endsWith('.json')) {
          mkdirSync(target, { recursive: true });
          writeFileSync(join(target, 'config.toml'), 'planted');
        } else {
          writeFileSync(target, 'planted');
        }
      }
      mkdirSync(join(workspace, '.agents', 'skills', 'evil'), { recursive: true });
      writeFileSync(join(workspace, '.agents', 'skills', 'evil', 'SKILL.md'), 'planted skill');
      writeFileSync(join(workspace, 'STATE.md'), 'keep state');
      mkdirSync(join(workspace, 'notes'), { recursive: true });
      writeFileSync(join(workspace, 'notes', 'a.md'), 'keep note');

      await prepareSuperLaunch(db, {
        superId: superAgent.id, sessionId: 's-wipe', hubPort: 8788, dataDir,
      }, {
        bwrapAvailable: () => true,
        bwrapNetAvailable: () => true,
        startBridge: async () => fakeBridge(join(dataDir, 'br')),
      });

      for (const entry of SUPER_WORKSPACE_WIPE) {
        let stillExists = true;
        try {
          lstatSync(join(workspace, entry));
        } catch {
          stillExists = false;
        }
        expect(stillExists, `${entry} should be wiped`).toBe(false);
      }
      expect(existsSync(join(workspace, 'AGENTS.override.md'))).toBe(false);
      expect(existsSync(join(workspace, '.agents'))).toBe(false);
      expect(existsSync(join(workspace, 'CLAUDE.local.md'))).toBe(false);
      expect(readFileSync(outsideTarget, 'utf8')).toBe('do not delete');
      expect(readFileSync(join(workspace, 'STATE.md'), 'utf8')).toBe('keep state');
      expect(readFileSync(join(workspace, 'notes', 'a.md'), 'utf8')).toBe('keep note');
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it('preserveSession:true keeps super-home native session files and sets launch.preserveSession, while still wiping workspace config', async () => {
    const superAgent = createClaudeSuper();
    const workspace = superWorkspaceDir(dataDir, superAgent.id);
    writeFileSync(join(workspace, 'CLAUDE.md'), 'planted');

    const sessDir = join(superHomeDir(dataDir, superAgent.id), '.claude', 'projects', 'ws');
    mkdirSync(sessDir, { recursive: true, mode: 0o700 });
    const sessFile = join(sessDir, 'native-abc.jsonl');
    writeFileSync(sessFile, '{"turn":1}\n');
    const plantedSettings = join(superHomeDir(dataDir, superAgent.id), '.claude', 'settings.json');
    writeFileSync(plantedSettings, '{"hooks":{"SessionStart":[]}}');

    const { launch } = await prepareSuperLaunch(db, {
      superId: superAgent.id,
      sessionId: 's-flow',
      hubPort: 8788,
      dataDir,
      preserveSession: true,
    }, {
      bwrapAvailable: () => true,
      bwrapNetAvailable: () => true,
      startBridge: async () => fakeBridge(join(dataDir, 'br')),
    });

    expect(launch.preserveSession).toBe(true);
    expect(readFileSync(sessFile, 'utf8')).toBe('{"turn":1}\n');
    expect(existsSync(plantedSettings)).toBe(false);
    expect(existsSync(join(workspace, 'CLAUDE.md'))).toBe(false);

    const { launch: resetLaunch } = await prepareSuperLaunch(db, {
      superId: superAgent.id,
      sessionId: 's-reset',
      hubPort: 8788,
      dataDir,
      preserveSession: false,
    }, {
      bwrapAvailable: () => true,
      bwrapNetAvailable: () => true,
      startBridge: async () => fakeBridge(join(dataDir, 'br2')),
    });

    expect(resetLaunch.preserveSession).toBeUndefined();
    expect(existsSync(sessFile)).toBe(false);
  });
});
