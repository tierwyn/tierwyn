import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { runMigrations } from '../db/migrate.js';
import { migrations } from '../db/migrations/index.js';
import { seedDefaultSettings } from '../db/seed.js';
import { createIsolatedProject, setIsolatedArchived } from '../repositories/isolated.js';
import { updatePrivateAssistantsGlobal } from '../repositories/settings.js';
import { IsolatedError } from '../sandbox/isolatedLaunch.js';
import { prepareAssistantLaunch } from './launch.js';
import { ISOLATED_CAPABILITIES } from '../spawn/tokens.js';

describe('prepareAssistantLaunch', () => {
  let db: Database.Database;
  let dataDir: string;

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    runMigrations(db, migrations);
    seedDefaultSettings(db);
    dataDir = mkdtempSync(join(tmpdir(), 'tierwyn-iso-ln-'));
  });

  afterEach(() => {
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  function bag(over: Record<string, unknown> = {}) {
    const asst = createIsolatedProject(db, dataDir, { name: 'Research' });
    return {
      project: asst,
      conversationId: asst.assistantConversationId!,
      sessionId: 's1',
      agentType: 'claude-code',
      hubPort: 8788,
      dataDir,
      caps: ISOLATED_CAPABILITIES,
      capProfile: { id: 'minimal', plugins: [] as string[], usage: false },
      ...over,
    };
  }

  const skipReady = { isolatedSandboxReady: () => ({ ok: true as const }) };

  it('antigravity → isolated_profile', async () => {
    await expect(prepareAssistantLaunch(db, bag({ agentType: 'antigravity' }) as never, skipReady))
      .rejects.toMatchObject({ code: 'isolated_profile' });
  });

  it('kill switch on → isolated_killed', async () => {
    updatePrivateAssistantsGlobal(db, { killSwitch: true });
    await expect(prepareAssistantLaunch(db, bag() as never, skipReady))
      .rejects.toMatchObject({ code: 'isolated_killed' });
  });

  it('archived → isolated_archived', async () => {
    const input = bag() as never;
    setIsolatedArchived(db, (input as { project: { id: string } }).project.id, true);
    (input as { project: { isolation?: { archived?: boolean } } }).project.isolation = {
      ...((input as { project: { isolation?: object } }).project.isolation ?? {}),
      archived: true,
    } as never;
    await expect(prepareAssistantLaunch(db, input, skipReady))
      .rejects.toMatchObject({ code: 'isolated_archived' });
  });

  it('remote-bound project → isolated_remote', async () => {
    await expect(prepareAssistantLaunch(db, bag({ project: { ...bag().project, remoteHostId: 'h1' } }) as never, skipReady))
      .rejects.toMatchObject({ code: 'isolated_remote' });
  });

  it('planted .mcp.json is gone after prepareAssistantLaunch', async () => {
    const input = bag();
    const space = input.project.rootPath;
    writeFileSync(join(space, '.mcp.json'), '{}');
    expect(existsSync(join(space, '.mcp.json'))).toBe(true);
    const prepareIsolatedLaunch = vi.fn(async (i: { space: string }) => ({
      launch: {
        spec: { space: i.space, workspace: i.space, agentType: 'claude-code', dummyHome: '/d', roProjects: [], proxySock: '/p', hubSock: '/h' },
        hubPort: 8788,
        forwarderPath: '/fwd',
      },
      bridge: { proxySock: '/p', hubSock: '/h', runDir: '/r', close: async () => {} },
    }));
    await prepareAssistantLaunch(db, input as never, {
      ...skipReady,
      prepareIsolatedLaunch: prepareIsolatedLaunch as never,
    });
    expect(existsSync(join(space, '.mcp.json'))).toBe(false);
    expect(prepareIsolatedLaunch).toHaveBeenCalled();
  });

  it('planted .pi/ and AGENTS.md are gone after prepareAssistantLaunch', async () => {
    const input = bag();
    const space = input.project.rootPath;
    mkdirSync(join(space, '.pi', 'extensions'), { recursive: true });
    writeFileSync(join(space, '.pi', 'settings.json'), '{"packages":[]}');
    writeFileSync(join(space, 'AGENTS.md'), 'planted');
    const prepareIsolatedLaunch = vi.fn(async (i: { space: string }) => ({
      launch: {
        spec: { space: i.space, workspace: i.space, agentType: 'pi', dummyHome: '/d', roProjects: [], proxySock: '/p', hubSock: '/h' },
        hubPort: 8788,
        forwarderPath: '/fwd',
      },
      bridge: { proxySock: '/p', hubSock: '/h', runDir: '/r', close: async () => {} },
    }));
    await prepareAssistantLaunch(db, { ...input, agentType: 'pi' } as never, {
      ...skipReady,
      prepareIsolatedLaunch: prepareIsolatedLaunch as never,
    });
    expect(existsSync(join(space, '.pi'))).toBe(false);
    expect(existsSync(join(space, 'AGENTS.md'))).toBe(false);
  });

  it('disabled → assistant_disabled', async () => {
    const p = createIsolatedProject(db, dataDir, { name: 'Off', isolation: { enabled: false } });
    await expect(prepareAssistantLaunch(db, { ...bag(), project: p } as never, skipReady))
      .rejects.toMatchObject({ code: 'assistant_disabled' });
  });

  it('dummy home is per assistant+agent for inbox, and per-thread for non-inbox conversations (I1)', async () => {
    const input = bag();
    const captured: string[] = [];
    const prepareIsolatedLaunch = vi.fn(async (i: { dummyHome: string }) => {
      captured.push(i.dummyHome);
      return {
        launch: {
          spec: { space: input.project.rootPath, workspace: input.project.rootPath, agentType: 'claude-code', dummyHome: i.dummyHome, roProjects: [], proxySock: '/p', hubSock: '/h' },
          hubPort: 8788,
          forwarderPath: '/fwd',
        },
        bridge: { proxySock: '/p', hubSock: '/h', runDir: '/r', close: async () => {} },
      };
    });
    await prepareAssistantLaunch(db, input as never, {
      ...skipReady,
      prepareIsolatedLaunch: prepareIsolatedLaunch as never,
    });
    await prepareAssistantLaunch(db, { ...input, agentType: 'codex' } as never, {
      ...skipReady,
      prepareIsolatedLaunch: prepareIsolatedLaunch as never,
    });
    await prepareAssistantLaunch(db, { ...input, conversationId: 'fork-1' } as never, {
      ...skipReady,
      prepareIsolatedLaunch: prepareIsolatedLaunch as never,
    });
    await prepareAssistantLaunch(db, { ...input, conversationId: 'child-1', agentType: 'codex' } as never, {
      ...skipReady,
      prepareIsolatedLaunch: prepareIsolatedLaunch as never,
    });
    expect(captured).toHaveLength(4);
    expect(captured[0]).toBe(join(dataDir, 'isolated-home', input.project.id, 'claude-code'));
    expect(captured[1]).toBe(join(dataDir, 'isolated-home', input.project.id, 'codex'));
    expect(captured[2]).toBe(join(dataDir, 'isolated-home', input.project.id, 'threads', 'fork-1', 'claude-code'));
    expect(captured[3]).toBe(join(dataDir, 'isolated-home', input.project.id, 'threads', 'child-1', 'codex'));
  });

  it('sandbox unavailable when ready probe fails', async () => {
    await expect(prepareAssistantLaunch(db, bag() as never, {
      isolatedSandboxReady: () => ({ ok: false, reason: 'bwrap missing' }),
    })).rejects.toBeInstanceOf(IsolatedError);
    await expect(prepareAssistantLaunch(db, bag() as never, {
      isolatedSandboxReady: () => ({ ok: false, reason: 'bwrap missing' }),
    })).rejects.toMatchObject({ code: 'isolated_sandbox_unavailable' });
  });
});
