import { createHash, randomBytes } from 'crypto';
import { describe, it, expect, vi } from 'vitest';
import Database from 'better-sqlite3';
import { runMigrations } from '../db/migrate.js';
import { migrations } from '../db/migrations/index.js';
import { createConversation } from './conversations.js';
import { createProject } from './projects.js';
import {
  createPendingHost,
  deleteRemoteHost,
  getRemoteHost,
  keyFingerprint,
  listRemoteHosts,
  redeemEnrollToken,
  remoteHostIdFor,
  saveHello,
  updateRemoteHost,
} from './remoteHosts.js';
import type { HostAgentSelection, NodeHello } from '@tierwyn/shared';

function fresh() {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db, migrations);
  return db;
}

const enroll = {
  publicKey: randomBytes(32).toString('base64'),
  hubOrigin: 'https://hub.example',
  hello: { hostname: 'node-a', protocol: 1 },
};

describe('remoteHosts repository', () => {
  it('redeem succeeds once and defaults to trusted', () => {
    const db = fresh();
    const hash = 'abc';
    createPendingHost(db, 'alpha', hash, Date.now() + 60_000);
    const first = redeemEnrollToken(db, hash, Date.now(), enroll);
    expect(first?.status).toBe('trusted');
    expect(first?.publicKey).toBe(enroll.publicKey);
    expect(redeemEnrollToken(db, hash, Date.now(), enroll)).toBeUndefined();
  });

  it('redeem with autoTrust false lands enrolled', () => {
    const db = fresh();
    const hash = 'manual';
    createPendingHost(db, 'manual', hash, Date.now() + 60_000, false);
    const first = redeemEnrollToken(db, hash, Date.now(), enroll);
    expect(first?.status).toBe('enrolled');
    expect(redeemEnrollToken(db, hash, Date.now(), enroll)).toBeUndefined();
  });

  it('redeem rejects expired', () => {
    const db = fresh();
    const hash = 'expired';
    createPendingHost(db, 'beta', hash, Date.now() - 1);
    expect(redeemEnrollToken(db, hash, Date.now(), enroll)).toBeUndefined();
  });

  it('single-use under concurrent redeem', () => {
    const db = fresh();
    const hash = 'once';
    createPendingHost(db, 'gamma', hash, Date.now() + 60_000);
    const a = redeemEnrollToken(db, hash, Date.now(), enroll);
    const b = redeemEnrollToken(db, hash, Date.now(), enroll);
    const winners = [a, b].filter(Boolean);
    expect(winners).toHaveLength(1);
  });

  it('token hash cleared after redeem', () => {
    const db = fresh();
    const hash = 'clear-me';
    const host = createPendingHost(db, 'delta', hash, Date.now() + 60_000);
    redeemEnrollToken(db, hash, Date.now(), enroll);
    const raw = db.prepare('SELECT enroll_token_hash FROM remote_hosts WHERE id=?')
      .get(host.id) as { enroll_token_hash: string | null };
    expect(raw.enroll_token_hash).toBeNull();
  });

  it('remoteHostIdFor resolves via conversation → project', () => {
    const db = fresh();
    const host = createPendingHost(db, 'eps', 'h', Date.now() + 60_000);
    const project = createProject(db, { name: 'P', rootPath: '/tmp/p', remoteHostId: host.id });
    const conv = createConversation(db, { projectId: project.id, title: 'c' });
    expect(remoteHostIdFor(db, { projectId: project.id })).toBe(host.id);
    expect(remoteHostIdFor(db, { conversationId: conv.id })).toBe(host.id);
  });

  it('delete refuses while a project references host', () => {
    const db = fresh();
    const host = createPendingHost(db, 'zeta', 'h', Date.now() + 60_000);
    createProject(db, { name: 'P', rootPath: '/tmp/p', remoteHostId: host.id });
    expect(deleteRemoteHost(db, host.id)).toEqual({ ok: false, projects: 1, projectNames: ['P'] });
  });

  it('delete with unbind nulls projects then removes the host', () => {
    const db = fresh();
    const host = createPendingHost(db, 'unbind-me', 'h', Date.now() + 60_000);
    const project = createProject(db, { name: 'P', rootPath: '/tmp/p', remoteHostId: host.id });
    expect(deleteRemoteHost(db, host.id, { unbind: true }))
      .toEqual({ ok: true, projects: 0, projectNames: ['P'] });
    expect(db.prepare('SELECT id FROM remote_hosts WHERE id = ?').get(host.id)).toBeUndefined();
    const row = db.prepare('SELECT remote_host_id FROM projects WHERE id = ?')
      .get(project.id) as { remote_host_id: string | null };
    expect(row.remote_host_id).toBeNull();
  });

  it('saveHello keeps a short version and drops empty, long, or non-string', () => {
    const db = fresh();
    const host = createPendingHost(db, 'ver', 'h', Date.now() + 60_000);
    redeemEnrollToken(db, 'h', Date.now(), enroll);
    const base = { protocol: 1, gitSha: 'deadbeef', hostname: 'n' } as NodeHello;

    saveHello(db, host.id, { ...base, version: '0.2.0' }, 1);
    expect(getRemoteHost(db, host.id)?.hello.version).toBe('0.2.0');

    saveHello(db, host.id, { ...base }, 2);
    expect(getRemoteHost(db, host.id)?.hello.version).toBeUndefined();

    saveHello(db, host.id, { ...base, version: '' }, 3);
    expect(getRemoteHost(db, host.id)?.hello.version).toBeUndefined();

    saveHello(db, host.id, { ...base, version: 'x'.repeat(33) }, 4);
    expect(getRemoteHost(db, host.id)?.hello.version).toBeUndefined();

    saveHello(db, host.id, { ...base, version: 12 as unknown as string }, 5);
    expect(getRemoteHost(db, host.id)?.hello.version).toBeUndefined();
  });

  it('fingerprint is stable', () => {
    const key = Buffer.from('ed25519-spki-bytes').toString('base64');
    const a = keyFingerprint(key);
    const b = keyFingerprint(key);
    expect(a).toBe(b);
    expect(a.startsWith('SHA256:')).toBe(true);
    expect(a.endsWith('=')).toBe(false);
    const raw = createHash('sha256').update(Buffer.from(key, 'base64')).digest('base64').replace(/=+$/, '');
    expect(a).toBe(`SHA256:${raw}`);
  });

  // remote_hosts.agent_selection (migration 2). SQL NULL = no selection, the
  // pre-feature default; anything else is JSON read through `parseHostSelection`.
  describe('agentSelection', () => {
    const full: HostAgentSelection = {
      agents: ['codex', 'claude-code'],
      profiles: { codex: ['codex:gpt-5', 'codex:o3'] },
    };
    const rawSelection = (db: Database.Database, id: string) =>
      (db.prepare('SELECT agent_selection FROM remote_hosts WHERE id = ?').get(id) as { agent_selection: string | null })
        .agent_selection;

    it('a new pending host has no selection, stored as SQL NULL', () => {
      const db = fresh();
      const host = createPendingHost(db, 'nosel', 'h', Date.now() + 60_000);
      expect(host.agentSelection).toBeNull();
      expect(rawSelection(db, host.id)).toBeNull();
    });

    it('round-trips null', () => {
      const db = fresh();
      const host = createPendingHost(db, 'nullsel', 'h', Date.now() + 60_000, true, { agentSelection: null });
      expect(host.agentSelection).toBeNull();
      expect(rawSelection(db, host.id)).toBeNull();
    });

    it('round-trips { agents: [] } — "nothing offered" is a selection, not NULL', () => {
      const db = fresh();
      const host = createPendingHost(db, 'none', 'h', Date.now() + 60_000, true, { agentSelection: { agents: [] } });
      expect(host.agentSelection).toEqual({ agents: [] });
      expect(JSON.parse(rawSelection(db, host.id)!)).toEqual({ agents: [] });
    });

    it('round-trips a full selection through create, get, list and redeem', () => {
      const db = fresh();
      const host = createPendingHost(db, 'full', 'h', Date.now() + 60_000, true, { agentSelection: full });
      expect(host.agentSelection).toEqual(full);
      expect(getRemoteHost(db, host.id)?.agentSelection).toEqual(full);
      expect(listRemoteHosts(db).map((h) => h.agentSelection)).toEqual([full]);
      // D4 enroll seed: redeem rewrites the row (status, key, hello) without touching the selection.
      expect(redeemEnrollToken(db, 'h', Date.now(), enroll)?.agentSelection).toEqual(full);
      expect(getRemoteHost(db, host.id)?.agentSelection).toEqual(full);
    });

    it('updateRemoteHost sets, then clears with null', () => {
      const db = fresh();
      const host = createPendingHost(db, 'upd', 'h', Date.now() + 60_000);
      expect(updateRemoteHost(db, host.id, { agentSelection: full })?.agentSelection).toEqual(full);
      expect(getRemoteHost(db, host.id)?.agentSelection).toEqual(full);
      expect(updateRemoteHost(db, host.id, { agentSelection: null })?.agentSelection).toBeNull();
      expect(getRemoteHost(db, host.id)?.agentSelection).toBeNull();
      expect(rawSelection(db, host.id)).toBeNull();
    });

    it('leaves the column untouched when the patch has no agentSelection', () => {
      const db = fresh();
      const host = createPendingHost(db, 'keep', 'h', Date.now() + 60_000);
      // A newer hub stored a field this hub does not know (D7 forward compat). The mapper
      // drops it on read, so an unrelated edit must not write the narrowed value back.
      const bytes = '{"agents":["codex"],"futureField":1}';
      db.prepare('UPDATE remote_hosts SET agent_selection = ? WHERE id = ?').run(bytes, host.id);

      updateRemoteHost(db, host.id, { name: 'renamed', description: 'd', allowMcpSecrets: false, allowAgentEnvSecrets: true });
      expect(rawSelection(db, host.id)).toBe(bytes);
      expect(getRemoteHost(db, host.id)).toMatchObject({
        name: 'renamed', description: 'd', allowMcpSecrets: false, allowAgentEnvSecrets: true,
        agentSelection: { agents: ['codex'] },
      });

      updateRemoteHost(db, host.id, { agentSelection: undefined });
      expect(rawSelection(db, host.id)).toBe(bytes);
    });

    it('a corrupt column value reads as null', () => {
      const db = fresh();
      const host = createPendingHost(db, 'corrupt', 'h', Date.now() + 60_000, true, { agentSelection: full });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        for (const bad of ['{not json', '[]', '42', '"codex"']) {
          db.prepare('UPDATE remote_hosts SET agent_selection = ? WHERE id = ?').run(bad, host.id);
          expect(getRemoteHost(db, host.id)?.agentSelection, bad).toBeNull();
          expect(listRemoteHosts(db)[0].agentSelection, bad).toBeNull();
        }
        expect(warn).toHaveBeenCalled();
      } finally {
        warn.mockRestore();
      }
    });
  });
});
