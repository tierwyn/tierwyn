import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { Database } from 'better-sqlite3';
import type { RemoteHostView } from '@tierwyn/shared';
import { openDb, setDb } from '../db/index.js';
import { runMigrations } from '../db/migrate.js';
import { migrations } from '../db/migrations/index.js';
import { seedCatalogue, enableAllAgents, seedDefaultSettings } from '../db/seed.js';
import { catalogue } from '../catalogue.js';
import { createProject } from '../repositories/projects.js';
import { createConversation } from '../repositories/conversations.js';
import { createSession } from '../repositories/sessions.js';
import { createPendingHost } from '../repositories/remoteHosts.js';
import { SessionManager } from '../sessionManager.js';
import { deliverLateral } from './deliver.js';

const PROFILE = 'claude-code:opus-4.8';

let db: Database;

beforeEach(() => {
  db = openDb(':memory:');
  runMigrations(db, migrations);
  seedCatalogue(db); enableAllAgents(db); seedDefaultSettings(db);
  setDb(db);
  catalogue.load(db);
});

// Phase B (D9 option B): the idle peer's last-session profile is switched off hub-wide; the
// project's host selects it. The wake pre-check must not drop the message as "profile gone".
describe('deliverLateral — host-only enable (Phase B)', () => {
  it('wakes an idle peer running a hub-disabled, host-selected profile on a remote project', async () => {
    db.prepare('UPDATE agent_models SET enabled_flag = 0 WHERE id = ?').run(PROFILE);
    catalogue.load(db);
    const host = createPendingHost(db, 'box', 'tok', Date.now() + 60_000);
    const project = createProject(db, { name: 'rp', rootPath: '/tmp/rp', remoteHostId: host.id });
    const target = createConversation(db, { projectId: project.id, title: 'peer' }).id;
    const sender = createConversation(db, { projectId: project.id, title: 'sender' }).id;
    createSession(db, { id: 's-peer', conversationId: target, agentId: 'claude-code', agentModelId: PROFILE });
    const view: RemoteHostView = {
      id: host.id, name: 'box', state: 'connected',
      hello: { agents: { 'claude-code': { installed: true, methods: [], allowed: true } }, models: { 'claude-code': [] } },
      selection: { agents: ['claude-code'], profiles: { 'claude-code': [PROFILE] } },
      allowMcpSecrets: true, createdAt: Date.now(),
    };
    const sm = new SessionManager({ broadcast: () => {}, remoteHosts: { view: (id) => (id === host.id ? view : undefined) } });
    const handlePrompt = vi.spyOn(sm, 'handlePrompt').mockResolvedValue('s2');

    const out = await deliverLateral(sm, target, 'hi', { replyTo: sender, role: 'impl', edgeId: 'e1', hop: 1, bytes: 2 });

    expect(out).toEqual({ decision: 'delivered_new_turn', delivered: 'new_turn' });
    expect(handlePrompt).toHaveBeenCalledWith(expect.objectContaining({
      projectId: project.id, conversationId: target, profileId: PROFILE, source: 'peer_message',
    }));
  });

  it('still drops a hub-disabled profile when the target has no selecting host', async () => {
    db.prepare('UPDATE agent_models SET enabled_flag = 0 WHERE id = ?').run(PROFILE);
    catalogue.load(db);
    const project = createProject(db, { name: 'hub', rootPath: '/tmp/hub' });
    const target = createConversation(db, { projectId: project.id, title: 'peer' }).id;
    const sender = createConversation(db, { projectId: project.id, title: 'sender' }).id;
    createSession(db, { id: 's-peer', conversationId: target, agentId: 'claude-code', agentModelId: PROFILE });
    const sm = new SessionManager({ broadcast: () => {} });
    const handlePrompt = vi.spyOn(sm, 'handlePrompt').mockResolvedValue('s2');

    const out = await deliverLateral(sm, target, 'hi', { replyTo: sender, edgeId: 'e1', hop: 1, bytes: 2 });

    expect(out).toEqual({ decision: 'dropped_no_session', delivered: 'dropped' });
    expect(handlePrompt).not.toHaveBeenCalled();
  });
});
