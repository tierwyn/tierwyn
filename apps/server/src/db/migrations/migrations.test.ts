import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { runMigrations } from '../migrate.js';
import { migrations } from './index.js';
import { ensureSuperInboxes } from '../../repositories/super.js';

const EXPECTED_TABLES = [
  'agent_commands', 'agent_model_overrides', 'agent_models', 'agents',
  'btw_queries', 'checkpoints',
  'conversations', 'conversation_timers', 'decision_usage', 'draft_prompts',
  'event_fts', 'event_fts_buffer', 'event_fts_config', 'event_fts_data',
  'event_fts_docsize', 'event_fts_idx',
  'events', 'git_commit_drafts', 'global_tasks', 'handoffs', 'isolated_grants', 'plugin_invocations', 'plugin_secrets', 'projects',
  'push_subscriptions',
  'schedule_jobs', 'schedule_packs', 'schedule_runs', 'schedule_steps', 'sessions', 'settings',
  'mcp_servers', 'memories', 'memories_fts', 'memories_fts_config', 'memories_fts_content',
  'memories_fts_data', 'memories_fts_docsize', 'memories_fts_idx',
  'mesh_edges', 'mesh_messages', 'remote_hosts', 'rule_presets',
  'super_agents', 'super_grants', 'super_cards', 'super_work_requests', 'super_decisions',
  'needs_you_dismissals',
  'shell_allow', 'spawn_edges', 'spawn_requests', 'summaries', 'tts_recordings',
];

function fresh() {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db, migrations);
  return db;
}
const cols = (db: Database.Database, t: string) =>
  (db.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).map((c) => c.name);

describe('baseline schema', () => {
  it('creates exactly the expected table set', () => {
    const names = (fresh().prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'"
    ).all() as { name: string }[]).map((r) => r.name).sort();
    expect(names).toEqual([...EXPECTED_TABLES, 'schema_migrations'].sort());
  });

  it('is idempotent — re-applying the SQL directly changes nothing', () => {
    const db = fresh();
    const snap = () => JSON.stringify(db.prepare(
      'SELECT type, name, sql FROM sqlite_master ORDER BY type, name'
    ).all());
    const before = snap();
    db.exec(migrations[0].sql);           // simulate re-run against a populated DB
    expect(snap()).toBe(before);
  });

  it('enforces the events → sessions foreign key', () => {
    const db = fresh();
    expect(() => db.prepare(
      'INSERT INTO events (id, session_id, type, payload, sender, ts) VALUES (?,?,?,?,?,?)'
    ).run('e1', 'no-such-session', 'message', '{}', 'agent', Date.now())).toThrow();
  });

  // Columns added by legacy migrations 009/012/016/017/031 — asserted here so the
  // squash cannot silently drop one.
  it('carries the columns the squashed chain accumulated', () => {
    const db = fresh();
    expect(cols(db, 'agent_models')).toEqual(expect.arrayContaining([
      'source', 'max_concurrent_spawns', 'max_grandchild_spawns', 'context_window',
    ]));
    expect(cols(db, 'sessions')).toContain('tokens_estimated');
    expect(cols(db, 'conversations')).toEqual(expect.arrayContaining([
      'parent_conversation_id', 'template_name', 'workdir_path', 'spawn_workdir',
      'last_viewed_at', 'kind', 'schedule_job_id', 'tags', 'designation',
    ]));
    expect(cols(db, 'draft_prompts')).toEqual(expect.arrayContaining([
      'auto_send', 'auto_send_profile_id', 'auto_send_agent', 'auto_send_model', 'profile_id',
    ]));
    expect(cols(db, 'projects')).toContain('system');
    expect(cols(db, 'projects')).toEqual(expect.arrayContaining(['kind', 'isolation']));
  });

  // FW-15 (migration 111): the column must exist AND default to an empty JSON
  // array, because the repository mapper JSON.parses it on every list row.
  it('adds conversations.tags defaulting to an empty JSON array', () => {
    const db = fresh();
    const col = (db.prepare('PRAGMA table_info(conversations)').all() as {
      name: string; type: string; notnull: number; dflt_value: string | null;
    }[]).find((c) => c.name === 'tags');
    expect(col).toBeDefined();
    expect(col!.type).toBe('TEXT');
    expect(col!.notnull).toBe(1);
    expect(col!.dflt_value).toBe("'[]'");
    db.prepare("INSERT INTO projects (id, name, root_path, created_at) VALUES ('p','P','/p',1)").run();
    db.prepare(
      'INSERT INTO conversations (id, project_id, title, created_at, updated_at) VALUES (?,?,?,?,?)'
    ).run('c', 'p', 'C', 1, 1);
    expect(
      (db.prepare('SELECT tags FROM conversations WHERE id = ?').get('c') as { tags: string }).tags,
    ).toBe('[]');
  });

  // Columns legacy migration 032 dropped — negative assertions guard against a
  // baseline regenerated from a drifted source reintroducing them.
  it('does not carry the columns migration 032 dropped', () => {
    const db = fresh();
    expect(cols(db, 'agent_models')).not.toContain('default_workdir');
    expect(cols(db, 'spawn_requests')).not.toContain('cwd');
    // prod.db carries an orphan conversations.preferred_profile_id that no code
    // reads; it must not be canonicalised into fresh installs.
    expect(cols(db, 'conversations')).not.toContain('preferred_profile_id');
  });

  it('creates spawn_requests with its full column set and both indexes', () => {
    const db = fresh();
    expect(cols(db, 'spawn_requests')).toEqual(expect.arrayContaining([
      'id', 'parent_conversation_id', 'parent_session_id', 'role', 'profile_id',
      'prompt', 'workdir', 'wait', 'notify_parent', 'designation', 'status',
      'child_conversation_id', 'created_at', 'decided_at', 'decided_by', 'error',
    ]));
    const idx = (db.prepare(
      "SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='spawn_requests'"
    ).all() as { name: string }[]).map((r) => r.name);
    expect(idx).toEqual(expect.arrayContaining([
      'idx_spawn_requests_parent', 'idx_spawn_requests_pending',
    ]));
  });

  // Legacy 028 — the FK must be ON DELETE CASCADE, not merely present.
  it('cascades spawn_requests on parent conversation delete', () => {
    const db = fresh();
    db.prepare('INSERT INTO projects (id,name,root_path,created_at) VALUES (?,?,?,?)')
      .run('p', 'p', '/tmp', Date.now());
    db.prepare('INSERT INTO conversations (id,project_id,title,created_at,updated_at) VALUES (?,?,?,?,?)')
      .run('c', 'p', 't', Date.now(), Date.now());
    db.prepare(
      `INSERT INTO spawn_requests (id, parent_conversation_id, parent_session_id, prompt, status, created_at)
       VALUES (?,?,?,?,?,?)`
    ).run('sr', 'c', 'sess', 'x', 'pending', Date.now());
    db.prepare('DELETE FROM conversations WHERE id = ?').run('c');
    expect((db.prepare("SELECT COUNT(*) c FROM spawn_requests WHERE id='sr'").get() as { c: number }).c).toBe(0);
  });

  // Legacy 042 — project_id is the durable home; conversation_id is optional.
  it('tts_recordings requires project_id and allows a null conversation_id', () => {
    const db = fresh();
    db.prepare('INSERT INTO projects (id,name,root_path,created_at) VALUES (?,?,?,?)')
      .run('p', 'P', '/p', Date.now());
    db.prepare(
      `INSERT INTO tts_recordings
         (id, project_id, conversation_id, created_at, source, mode, provider, voice, title, spoken_text, path, bytes)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`
    ).run('r1', 'p', null, Date.now(), 'file', 'as-is', 'piper', 'v', 't', 't', 'a.wav', 4);
    expect((db.prepare('SELECT conversation_id FROM tts_recordings WHERE id=?')
      .get('r1') as { conversation_id: string | null }).conversation_id).toBeNull();

    expect(() => db.prepare(
      `INSERT INTO tts_recordings
         (id, project_id, conversation_id, created_at, source, mode, provider, voice, title, spoken_text, path, bytes)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`
    ).run('r2', null, null, Date.now(), 'file', 'as-is', 'piper', 'v', 't', 't', 'b.wav', 4)).toThrow();
  });

  // Legacy 038 — schedule_kind CHECK must accept 'once'.
  it("schedule_jobs accepts schedule_kind 'once' and rejects garbage", () => {
    const db = fresh();
    const kinds = db.prepare("SELECT sql FROM sqlite_master WHERE name='schedule_jobs'").get() as { sql: string };
    expect(kinds.sql).toContain("schedule_kind IN ('interval','cron','once')");
  });

  // FW-7 (migration 110): context_window must be a NULLABLE integer with no
  // default — NULL means "window unknown", and a 0 default would be
  // indistinguishable from a real (impossible) zero-size window.
  it('adds a nullable integer agent_models.context_window with no default', () => {
    const db = fresh();
    const col = (db.prepare("PRAGMA table_info(agent_models)").all() as {
      name: string; type: string; notnull: number; dflt_value: string | null;
    }[]).find((c) => c.name === 'context_window');
    expect(col).toBeDefined();
    expect(col!.type).toBe('INTEGER');
    expect(col!.notnull).toBe(0);
    expect(col!.dflt_value).toBeNull();

    // A row may be inserted without it, and it reads back as NULL.
    db.prepare("INSERT INTO agents (id,type,label,description,executable_path,env_vars,created_at) VALUES ('pi','pi','Pi','',NULL,'{}',0)").run();
    db.prepare(
      `INSERT INTO agent_models (id, agent_id, model_name, label, provider, vision_flag, steer_flag, enabled_flag, description, source, created_at)
       VALUES ('pi:x','pi','x','Pi · x',NULL,0,0,1,'','discovered',0)`
    ).run();
    const row = db.prepare("SELECT context_window FROM agent_models WHERE id='pi:x'")
      .get() as { context_window: number | null };
    expect(row.context_window).toBeNull();
  });

  // Migration 124: timers die with their conversation (FK cascade, not a manual
  // DELETE in repositories/conversations.ts).
  it('cascades conversation_timers on conversation delete', () => {
    const db = fresh();
    db.prepare('INSERT INTO projects (id,name,root_path,created_at) VALUES (?,?,?,?)')
      .run('p', 'P', '/tmp', Date.now());
    db.prepare('INSERT INTO conversations (id,project_id,title,created_at,updated_at) VALUES (?,?,?,?,?)')
      .run('c', 'p', 't', Date.now(), Date.now());
    db.prepare(
      `INSERT INTO conversation_timers (id, conversation_id, prompt, profile_id, fire_at_ms, created_at)
       VALUES (?,?,?,?,?,?)`,
    ).run('t1', 'c', 'ping', 'claude-code:x', Date.now() + 60_000, Date.now());
    db.prepare('DELETE FROM conversations WHERE id = ?').run('c');
    expect((db.prepare("SELECT COUNT(*) c FROM conversation_timers").get() as { c: number }).c).toBe(0);
  });

  // Schema the 101-127 chain accumulated (squashed 2026-09-26).
  it('carries the columns the 101-127 chain accumulated', () => {
    const db = fresh();
    expect(cols(db, 'btw_queries')).toContain('forked_conv_id');
    expect(cols(db, 'sessions')).toContain('preamble_fp');
    expect(cols(db, 'schedule_jobs')).toContain('variables');
    expect(cols(db, 'schedule_jobs')).toContain('capability_profile');
    expect(cols(db, 'plugin_secrets')).toContain('key_id');
    expect(cols(db, 'agents')).toContain('enabled_flag');
    expect(cols(db, 'conversations')).toEqual(expect.arrayContaining(['pinned', 'archived', 'description', 'description_source']));
    expect(cols(db, 'conversation_timers')).toEqual(expect.arrayContaining([
      'id', 'conversation_id', 'prompt', 'profile_id', 'fire_at_ms', 'created_at',
      'cancelled_at', 'fired_at', 'error', 'effort', 'options', 'attachments', 'handoff_override',
    ]));
    expect(db.pragma('foreign_key_list(mesh_edges)')).toEqual([]);
    expect(db.pragma('foreign_key_list(mesh_messages)')).toEqual([]);
  });
  describe('139 handoffs fresh requested_mode', () => {
    const ins = (db: Database.Database, id: string, mode: string) => db.prepare(
      "INSERT INTO handoffs (id, conversation_id, from_profile_id, to_profile_id, requested_mode, resolved_mode, anchor_event_id, created_at) VALUES (?, 'c', 'a', 'b', ?, 'fresh', 'e', 1)"
    ).run(id, mode);
    const seed = (db: Database.Database) => {
      db.prepare("INSERT INTO projects (id,name,root_path,created_at) VALUES ('p','P','/p',1)").run();
      db.prepare('INSERT INTO conversations (id, project_id, title, created_at, updated_at) VALUES (?,?,?,?,?)').run('c', 'p', 't', 1, 1);
    };

    it('accepts fresh, still rejects bogus, keeps both indexes', () => {
      const db = fresh();
      seed(db);
      ins(db, 'h1', 'fresh');
      expect(() => ins(db, 'h2', 'bogus')).toThrow(/CHECK/);
      const idx = (db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='handoffs'").all() as { name: string }[]).map((r) => r.name);
      expect(idx).toEqual(expect.arrayContaining(['idx_handoffs_anchor', 'idx_handoffs_conversation']));
    });

  });

  describe('145 remote_hosts', () => {
    it("creates remote_hosts with allow_mcp_secrets default 1 and transport default 'wss'", () => {
      const db = fresh();
      db.prepare("INSERT INTO remote_hosts (id, name, created_at, updated_at) VALUES ('h','H',1,1)").run();
      const row = db.prepare('SELECT allow_mcp_secrets, transport FROM remote_hosts WHERE id=?')
        .get('h') as { allow_mcp_secrets: number; transport: string };
      expect(row.allow_mcp_secrets).toBe(1);
      expect(row.transport).toBe('wss');
    });

    it('projects.remote_host_id exists', () => {
      expect(cols(fresh(), 'projects')).toContain('remote_host_id');
    });
  });

  describe('146 mcp placement', () => {
    it("adds mcp_servers.placement defaulting to 'auto', CHECK-constrained", () => {
      const db = fresh();
      const col = (db.prepare('PRAGMA table_info(mcp_servers)').all() as {
        name: string; dflt_value: string | null;
      }[]).find((c) => c.name === 'placement');
      expect(col?.dflt_value).toBe("'auto'");
      // a row that existed before 146 (no placement value supplied) reads back 'auto'
      db.prepare(
        "INSERT INTO mcp_servers (id, transport, created_at, updated_at) VALUES ('s1', 'stdio', 1, 1)",
      ).run();
      expect(db.prepare('SELECT placement FROM mcp_servers WHERE id = ?').get('s1'))
        .toEqual({ placement: 'auto' });
      expect(() => db.prepare(
        "INSERT INTO mcp_servers (id, transport, created_at, updated_at, placement) VALUES ('s2', 'stdio', 1, 1, 'cloud')",
      ).run()).toThrow(/CHECK|constraint/i);
    });
  });

  describe('147 project trust_repo_config', () => {
    it('adds projects.trust_repo_config defaulting to 0', () => {
      const db = fresh();
      expect(cols(db, 'projects')).toContain('trust_repo_config');
      db.prepare("INSERT INTO projects (id, name, root_path, created_at) VALUES ('p1', 'P1', '/tmp/p1', 1)").run();
      const row = db.prepare('SELECT trust_repo_config FROM projects WHERE id = ?').get('p1') as { trust_repo_config: number };
      expect(row.trust_repo_config).toBe(0);
    });
  });

  describe('148 sandbox', () => {
    it('adds conversations.sandbox and projects.sandbox defaulting to null', () => {
      const db = fresh();
      expect(cols(db, 'conversations')).toContain('sandbox');
      expect(cols(db, 'projects')).toContain('sandbox');
      db.prepare("INSERT INTO projects (id, name, root_path, created_at) VALUES ('p1', 'P1', '/tmp/p1', 1)").run();
      db.prepare("INSERT INTO conversations (id, project_id, title, created_at, updated_at) VALUES ('c1', 'p1', 't', 1, 1)").run();
      expect((db.prepare('SELECT sandbox FROM projects WHERE id = ?').get('p1') as { sandbox: string | null }).sandbox).toBeNull();
      expect((db.prepare('SELECT sandbox FROM conversations WHERE id = ?').get('c1') as { sandbox: string | null }).sandbox).toBeNull();
    });
  });

  describe('149 sandbox wave 2', () => {

    it('fresh DB seeds a default sandbox settings row', () => {
      const db = fresh();
      const row = db.prepare("SELECT value FROM settings WHERE key = 'sandbox'").get() as { value: string };
      expect(JSON.parse(row.value)).toEqual({ global: false, defaults: [], hostPaths: {} });
    });

    it('re-run is a no-op (already stamped)', () => {
      const db = fresh();
      const before = db.prepare("SELECT value FROM settings WHERE key = 'sandbox'").get();
      runMigrations(db, migrations);
      expect(db.prepare("SELECT value FROM settings WHERE key = 'sandbox'").get()).toEqual(before);
    });
  });

  describe('150 remote_hosts.auto_trust', () => {
    it('adds auto_trust NOT NULL DEFAULT 1', () => {
      const db = fresh();
      const col = (db.prepare('PRAGMA table_info(remote_hosts)').all() as {
        name: string; type: string; notnull: number; dflt_value: string | null;
      }[]).find((c) => c.name === 'auto_trust');
      expect(col).toBeDefined();
      expect(col!.type).toBe('INTEGER');
      expect(col!.notnull).toBe(1);
      expect(col!.dflt_value).toBe('1');
    });
  });

  describe('151 remote_hosts.description', () => {
    it('adds a nullable description column', () => {
      const db = fresh();
      const col = (db.prepare('PRAGMA table_info(remote_hosts)').all() as {
        name: string; type: string; notnull: number; dflt_value: string | null;
      }[]).find((c) => c.name === 'description');
      expect(col).toBeDefined();
      expect(col!.type).toBe('TEXT');
      expect(col!.notnull).toBe(0);
      expect(col!.dflt_value).toBeNull();
    });
  });

  describe('152 remote_hosts.allow_agent_env_secrets', () => {
    it('adds a NOT NULL DEFAULT 0 toggle', () => {
      const db = fresh();
      const col = (db.prepare('PRAGMA table_info(remote_hosts)').all() as {
        name: string; type: string; notnull: number; dflt_value: string | null;
      }[]).find((c) => c.name === 'allow_agent_env_secrets');
      expect(col).toBeDefined();
      expect(col!.type).toBe('INTEGER');
      expect(col!.notnull).toBe(1);
      expect(col!.dflt_value).toBe('0');
    });

    it('pre-existing rows default to 0', () => {
      const db = fresh();
      db.prepare("INSERT INTO remote_hosts (id, name, created_at, updated_at) VALUES ('h1', 'box', 0, 0)").run();
      const row = db.prepare('SELECT allow_agent_env_secrets FROM remote_hosts LIMIT 1').get() as
        { allow_agent_env_secrets: number } | undefined;
      expect(row).toBeDefined();
      expect(row!.allow_agent_env_secrets).toBe(0);
    });
  });

  describe('153 memories', () => {
    it('creates memories with AUTOINCREMENT and memories_fts', () => {
      const db = fresh();
      expect(cols(db, 'memories')).toEqual(expect.arrayContaining([
        'id', 'project_id', 'kind', 'text', 'status', 'superseded_by',
        'rule_suggestion', 'rule_reason', 'flag_reason',
        'created_by_agent', 'created_by_conversation', 'created_at',
      ]));
      const names = (db.prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'memories%'",
      ).all() as { name: string }[]).map((r) => r.name);
      expect(names).toEqual(expect.arrayContaining(['memories', 'memories_fts']));
    });
  });

  describe('154 events startup indexes', () => {
    const plan = (db: Database.Database, sql: string) =>
      (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map((r) => r.detail).join('\n');

    it('closeStaleSessions and listOrphanShellToolCalls never full-scan events', () => {
      const db = fresh();
      const stale = plan(db, `SELECT e.session_id FROM events e JOIN sessions s ON s.id = e.session_id
        WHERE e.type = 'status' AND json_extract(e.payload, '$.status') = 'running'
          AND NOT EXISTS (SELECT 1 FROM events e2 WHERE e2.session_id = e.session_id AND e2.type = 'status'
            AND json_extract(e2.payload, '$.status') IN ('done', 'error', 'idle'))
        GROUP BY e.session_id`);
      expect(stale).toContain('idx_events_status_session');
      const orphan = plan(db, `SELECT json_extract(c.payload,'$.toolUseId') FROM events c JOIN sessions s ON s.id = c.session_id
        WHERE c.type = 'tool_call' AND c.sender = 'user' AND json_extract(c.payload,'$.name') = 'shell'
          AND json_extract(c.payload,'$.toolUseId') IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM events r WHERE r.type = 'tool_result'
            AND json_extract(r.payload,'$.toolUseId') = json_extract(c.payload,'$.toolUseId'))`);
      expect(orphan).toContain('idx_events_user_tool_call');
      expect(orphan).toContain('idx_events_tool_result_use_id');
      expect(orphan).not.toMatch(/SCAN (c|r)$/m);
    });
  });

  describe('155 project agent_search_scope', () => {
    it('adds projects.agent_search_scope nullable TEXT', () => {
      const db = fresh();
      const col = (db.prepare("PRAGMA table_info('projects')").all() as {
        name: string; type: string; notnull: number; dflt_value: string | null;
      }[]).find((c) => c.name === 'agent_search_scope');
      expect(col).toBeDefined();
      expect(col!.type).toBe('TEXT');
      expect(col!.notnull).toBe(0);
      expect(col!.dflt_value).toBeNull();
    });
  });

  describe('156 conversation effort', () => {
    it('adds conversations.effort nullable TEXT', () => {
      const db = fresh();
      const col = (db.prepare("PRAGMA table_info('conversations')").all() as {
        name: string; type: string; notnull: number;
      }[]).find((c) => c.name === 'effort');
      expect(col).toMatchObject({ type: 'TEXT', notnull: 0 });
    });
  });

  // Migration 2 — the first post-squash migration. Per-host agent/model selection
  // (packages/shared `HostAgentSelection`). NULL = no selection = the pre-feature
  // behaviour, byte-for-byte; that default is the migration-safety oracle.
  describe('002 remote_hosts.agent_selection', () => {
    type Col = { name: string; type: string; notnull: number; dflt_value: string | null };
    const col = (db: Database.Database) =>
      (db.prepare('PRAGMA table_info(remote_hosts)').all() as Col[]).find((c) => c.name === 'agent_selection');
    const versions = (db: Database.Database) =>
      (db.prepare('SELECT version FROM schema_migrations ORDER BY version').all() as { version: number }[])
        .map((r) => r.version);

    it('adds a nullable TEXT column with no default', () => {
      const db = fresh();
      expect(col(db)).toMatchObject({ type: 'TEXT', notnull: 0, dflt_value: null });
      db.prepare("INSERT INTO remote_hosts (id, name, created_at, updated_at) VALUES ('h1', 'box', 1, 1)").run();
      expect(db.prepare('SELECT agent_selection FROM remote_hosts WHERE id = ?').get('h1'))
        .toEqual({ agent_selection: null });
    });

    // runMigrations skips stamped versions, so this is what an install that stopped
    // at the squash sees on its next start: only 002 runs, over the live rows.
    it('applies on a DB stamped {1}, leaving pre-existing rows NULL and intact', () => {
      const db = new Database(':memory:');
      db.pragma('foreign_keys = ON');
      runMigrations(db, migrations.filter((m) => m.version === 1));
      expect(versions(db)).toEqual([1]);
      expect(col(db)).toBeUndefined();
      db.prepare(
        "INSERT INTO remote_hosts (id, name, status, description, created_at, updated_at) VALUES ('h1', 'box', 'trusted', 'keep me', 7, 8)",
      ).run();
      db.prepare(
        "INSERT INTO projects (id, name, root_path, remote_host_id, created_at) VALUES ('p1', 'P', '/p', 'h1', 1)",
      ).run();
      db.prepare('UPDATE schema_migrations SET applied_at = 12345 WHERE version = 1').run();

      runMigrations(db, migrations);

      expect(versions(db)).toContain(2);
      expect(col(db)).toMatchObject({ type: 'TEXT', notnull: 0, dflt_value: null });
      // Only the missing migration ran: the baseline's own stamp is untouched.
      expect(db.prepare('SELECT applied_at FROM schema_migrations WHERE version = 1').get())
        .toEqual({ applied_at: 12345 });
      expect(db.prepare(
        'SELECT id, name, status, description, agent_selection, created_at, updated_at FROM remote_hosts',
      ).all()).toEqual([
        { id: 'h1', name: 'box', status: 'trusted', description: 'keep me', agent_selection: null, created_at: 7, updated_at: 8 },
      ]);
      expect(db.prepare('SELECT remote_host_id FROM projects WHERE id = ?').get('p1'))
        .toEqual({ remote_host_id: 'h1' });
    });

    it('is a no-op once stamped (ADD COLUMN would fail on a second run)', () => {
      const db = fresh();
      const snap = () => JSON.stringify(db.prepare(
        'SELECT type, name, sql FROM sqlite_master ORDER BY type, name'
      ).all());
      const before = snap();
      const stamped = versions(db);
      runMigrations(db, migrations);
      expect(snap()).toBe(before);
      expect(versions(db)).toEqual(stamped);
    });
  });

  describe('003 super foundation', () => {
    const versions = (db: Database.Database) =>
      (db.prepare('SELECT version FROM schema_migrations ORDER BY version').all() as { version: number }[])
        .map((r) => r.version);

    function seedSuper(db: Database.Database) {
      db.prepare("INSERT INTO projects (id, name, root_path, created_at) VALUES ('p','P','/p',1)").run();
      db.prepare(
        "INSERT INTO super_agents (id, name, enabled, project_id, settings, created_at) VALUES ('s','Coordinator',0,'p','{}',1)",
      ).run();
    }

    it('creates super_grants.level and rejects admin / duplicate edges', () => {
      const db = fresh();
      expect(cols(db, 'super_grants')).toContain('level');
      seedSuper(db);
      db.prepare(
        "INSERT INTO super_grants (id, super_id, target_kind, target_id, level, created_at) VALUES ('g1','s','project','p1','observe',1)",
      ).run();
      expect(() => db.prepare(
        "INSERT INTO super_grants (id, super_id, target_kind, target_id, level, created_at) VALUES ('g2','s','project','p2','admin',1)",
      ).run()).toThrow(/CHECK|constraint/i);
      expect(() => db.prepare(
        "INSERT INTO super_grants (id, super_id, target_kind, target_id, level, created_at) VALUES ('g3','s','project','p1','request',1)",
      ).run()).toThrow(/UNIQUE|constraint/i);
    });

    it('defaults remote_hosts.super_access to 0 and stamps schema_migrations at 3', () => {
      const db = fresh();
      db.prepare("INSERT INTO remote_hosts (id, name, created_at, updated_at) VALUES ('h','H',1,1)").run();
      expect(db.prepare('SELECT super_access FROM remote_hosts WHERE id=?').get('h'))
        .toEqual({ super_access: 0 });
      expect(Math.max(...versions(db))).toBeGreaterThanOrEqual(3);
    });
  });

  describe('004 super requests', () => {
    const versions = (db: Database.Database) =>
      (db.prepare('SELECT version FROM schema_migrations ORDER BY version').all() as { version: number }[])
        .map((r) => r.version);

    function seedSuper(db: Database.Database) {
      db.prepare("INSERT INTO projects (id, name, root_path, created_at) VALUES ('p','P','/p',1)").run();
      db.prepare(
        "INSERT INTO super_agents (id, name, enabled, project_id, settings, created_at) VALUES ('s','Coordinator',0,'p','{}',1)",
      ).run();
    }

    it('creates super_cards / super_work_requests / super_decisions and stamps schema_migrations at 4', () => {
      const db = fresh();
      expect(cols(db, 'super_cards')).toEqual(expect.arrayContaining([
        'id', 'super_id', 'conversation_id', 'origin', 'status', 'expires_at', 'created_at', 'decided_at',
      ]));
      expect(cols(db, 'super_work_requests')).toEqual(expect.arrayContaining([
        'id', 'card_id', 'status', 'dispatched_at', 'notified_at', 'acked_at', 'stuck_notified_at',
      ]));
      expect(cols(db, 'super_decisions')).toContain('kind');
      expect(Math.max(...versions(db))).toBeGreaterThanOrEqual(4);
    });

    it('rejects invalid card origin and invalid work-request status', () => {
      const db = fresh();
      seedSuper(db);
      expect(() => db.prepare(
        "INSERT INTO super_cards (id, super_id, conversation_id, origin, status, expires_at, created_at) VALUES ('c1','s','cv','forged','proposed',1,1)",
      ).run()).toThrow(/CHECK|constraint/i);
      db.prepare(
        "INSERT INTO super_cards (id, super_id, conversation_id, origin, status, expires_at, created_at) VALUES ('c1','s','cv','operator_asked','proposed',1,1)",
      ).run();
      expect(() => db.prepare(
        `INSERT INTO super_work_requests (id, super_id, requesting_conversation_id, card_id, project_id, mode, goal, origin, profile_id, status, created_at)
         VALUES ('r1','s','cv','c1','p','new','g','operator_asked','prof','running',1)`,
      ).run()).toThrow(/CHECK|constraint/i);
    });
  });

  describe('005 needs-you dismissals', () => {
    const versions = (db: Database.Database) =>
      (db.prepare('SELECT version FROM schema_migrations ORDER BY version').all() as { version: number }[])
        .map((r) => r.version);

    it('creates needs_you_dismissals and stamps schema_migrations at 5', () => {
      const db = fresh();
      expect(cols(db, 'needs_you_dismissals')).toEqual(
        expect.arrayContaining(['kind', 'ref_id', 'dismissed_at']),
      );
      expect(Math.max(...versions(db))).toBeGreaterThanOrEqual(5);
    });

    it('upserts on (kind, ref_id)', () => {
      const db = fresh();
      db.prepare(
        "INSERT INTO needs_you_dismissals (kind, ref_id, dismissed_at) VALUES ('errored_child','c1',1)",
      ).run();
      expect(() => db.prepare(
        "INSERT INTO needs_you_dismissals (kind, ref_id, dismissed_at) VALUES ('errored_child','c1',2)",
      ).run()).toThrow(/UNIQUE|constraint/i);
      db.prepare(
        `INSERT INTO needs_you_dismissals (kind, ref_id, dismissed_at) VALUES ('errored_child','c1',3)
         ON CONFLICT(kind, ref_id) DO UPDATE SET dismissed_at = excluded.dismissed_at`,
      ).run();
      expect(
        db.prepare("SELECT dismissed_at FROM needs_you_dismissals WHERE kind='errored_child' AND ref_id='c1'")
          .get(),
      ).toEqual({ dismissed_at: 3 });
    });
  });

  describe('006 super_agents.conversation_id + ensureSuperInboxes', () => {
    it('adds conversation_id column + unique index and backfills newest conversation', () => {
      const db = new Database(':memory:');
      db.pragma('foreign_keys = ON');
      runMigrations(db, migrations.slice(0, 5));
      db.prepare("INSERT INTO projects (id, name, root_path, created_at, system) VALUES ('sp1','Super','/tmp/sp1',1,1)").run();
      db.prepare(
        "INSERT INTO super_agents (id, name, enabled, project_id, profile_id, settings, created_at) VALUES ('sa1','Super',0,'sp1',NULL,'{}',1)",
      ).run();
      db.prepare("INSERT INTO conversations (id, project_id, title, created_at, updated_at) VALUES ('c_old','sp1','Old',1,100)").run();
      db.prepare("INSERT INTO conversations (id, project_id, title, created_at, updated_at) VALUES ('c_new','sp1','New',2,200)").run();

      runMigrations(db, migrations);

      expect(cols(db, 'super_agents')).toContain('conversation_id');
      const indexes = (db.prepare("PRAGMA index_list('super_agents')").all() as { name: string; unique: number }[]);
      expect(indexes.some((i) => i.name === 'idx_super_agents_conversation' && i.unique === 1)).toBe(true);
      const row = db.prepare("SELECT conversation_id FROM super_agents WHERE id = 'sa1'").get() as { conversation_id: string };
      expect(row.conversation_id).toBe('c_new');

      // Boot repair archives the old side thread and keeps the inbox unarchived
      const repaired = ensureSuperInboxes(db);
      expect(repaired).toEqual({ created: 0, archived: 1 });
      const oldConv = db.prepare("SELECT archived FROM conversations WHERE id = 'c_old'").get() as { archived: number };
      const newConv = db.prepare("SELECT archived FROM conversations WHERE id = 'c_new'").get() as { archived: number };
      expect(oldConv.archived).toBe(1);
      expect(newConv.archived).toBe(0);
    });

    it('ensureSuperInboxes creates a missing inbox when conversation_id is NULL', () => {
      const db = fresh();
      db.prepare("INSERT INTO projects (id, name, root_path, created_at, system) VALUES ('sp2','Empty','/tmp/sp2',1,1)").run();
      db.prepare(
        "INSERT INTO super_agents (id, name, enabled, project_id, profile_id, settings, created_at) VALUES ('sa2','Empty',0,'sp2',NULL,'{}',1)",
      ).run();
      const repaired = ensureSuperInboxes(db);
      expect(repaired).toEqual({ created: 1, archived: 0 });
      const row = db.prepare("SELECT conversation_id FROM super_agents WHERE id = 'sa2'").get() as { conversation_id: string | null };
      expect(row.conversation_id).toBeTruthy();
      // Idempotent
      expect(ensureSuperInboxes(db)).toEqual({ created: 0, archived: 0 });
    });
  });

  describe('007 events.agent_model_id index', () => {
    it('creates non-partial idx_events_agent_model and uses it for agent_model_id lookups', () => {
      const db = fresh();
      const versions = (db.prepare('SELECT version FROM schema_migrations ORDER BY version').all() as { version: number }[])
        .map((r) => r.version);
      expect(versions).toContain(7);

      const indexes = db.prepare("PRAGMA index_list('events')").all() as {
        name: string;
        unique: number;
        partial: number;
      }[];
      const idx = indexes.find((i) => i.name === 'idx_events_agent_model');
      expect(idx).toBeDefined();
      expect(idx!.partial).toBe(0);

      const plan = (db.prepare(
        "EXPLAIN QUERY PLAN SELECT 1 FROM events WHERE agent_model_id = 'm1'",
      ).all() as { detail: string }[]).map((r) => r.detail).join('\n');
      expect(plan).toContain('idx_events_agent_model');
    });
  });

  describe('011 schedule_jobs.fallback_profile_ids', () => {
    type Col = { name: string; type: string; notnull: number; dflt_value: string | null };
    const col = (db: Database.Database) =>
      (db.prepare('PRAGMA table_info(schedule_jobs)').all() as Col[])
        .find((c) => c.name === 'fallback_profile_ids');
    const versions = (db: Database.Database) =>
      (db.prepare('SELECT version FROM schema_migrations ORDER BY version').all() as { version: number }[])
        .map((r) => r.version);

    function seedJob(db: Database.Database) {
      db.prepare("INSERT INTO projects (id, name, root_path, created_at) VALUES ('p','P','/p',1)").run();
      db.prepare(
        'INSERT INTO conversations (id, project_id, title, created_at, updated_at) VALUES (?,?,?,?,?)',
      ).run('h', 'p', 'home', 1, 1);
      db.prepare(
        `INSERT INTO schedule_jobs (
           id, project_id, name, timezone, schedule_kind, schedule_expr,
           profile_id, home_conversation_id, prompt_template, next_fire_at, created_at, updated_at
         ) VALUES ('j1','p','job','UTC','once','{"atMs":1}','claude-code:opus-4.8','h','do it',1,1,1)`,
      ).run();
    }

    it('adds a nullable TEXT column with no default', () => {
      const db = fresh();
      expect(col(db)).toMatchObject({ type: 'TEXT', notnull: 0, dflt_value: null });
      seedJob(db);
      expect(db.prepare('SELECT fallback_profile_ids FROM schedule_jobs WHERE id = ?').get('j1'))
        .toEqual({ fallback_profile_ids: null });
    });

    it('applies on a DB stamped through 10, leaving pre-existing jobs NULL', () => {
      const db = new Database(':memory:');
      db.pragma('foreign_keys = ON');
      runMigrations(db, migrations.filter((m) => m.version <= 10));
      expect(versions(db).includes(11)).toBe(false);
      expect(col(db)).toBeUndefined();
      seedJob(db);
      db.prepare('UPDATE schema_migrations SET applied_at = 12345 WHERE version = 10').run();

      runMigrations(db, migrations);

      expect(versions(db)).toContain(11);
      expect(col(db)).toMatchObject({ type: 'TEXT', notnull: 0, dflt_value: null });
      expect(db.prepare('SELECT applied_at FROM schema_migrations WHERE version = 10').get())
        .toEqual({ applied_at: 12345 });
      expect(db.prepare('SELECT fallback_profile_ids FROM schedule_jobs WHERE id = ?').get('j1'))
        .toEqual({ fallback_profile_ids: null });
    });

    it('is a no-op once stamped (ADD COLUMN would fail on a second run)', () => {
      const db = fresh();
      const snap = () => JSON.stringify(db.prepare(
        'SELECT type, name, sql FROM sqlite_master ORDER BY type, name',
      ).all());
      const before = snap();
      const stamped = versions(db);
      runMigrations(db, migrations);
      expect(snap()).toBe(before);
      expect(versions(db)).toEqual(stamped);
    });
  });

  describe('014_project_custom_sandbox (projects.sandbox_custom)', () => {
    const versions = (db: Database.Database) =>
      (db.prepare('SELECT version FROM schema_migrations ORDER BY version').all() as Array<{ version: number }>).map((r) => r.version);
    function col(db: Database.Database) {
      const cols = db.prepare('PRAGMA table_info(projects)').all() as Array<{ name: string; type: string; notnull: number; dflt_value: string | null }>;
      return cols.find((c) => c.name === 'sandbox_custom');
    }

    it('upgrades a v13 DB without changing existing project sandbox values and leaves sandbox_custom NULL', () => {
      const db = new Database(':memory:');
      db.pragma('foreign_keys = ON');
      runMigrations(db, migrations.filter((m) => m.version <= 13));
      expect(versions(db).includes(14)).toBe(false);
      expect(col(db)).toBeUndefined();

      db.prepare('INSERT INTO projects (id, name, root_path, created_at, sandbox) VALUES (?,?,?,?,?)').run('p-on', 'On', '/tmp/on', 1, 'on');
      db.prepare('INSERT INTO projects (id, name, root_path, created_at, sandbox) VALUES (?,?,?,?,?)').run('p-off', 'Off', '/tmp/off', 2, 'off');
      db.prepare('INSERT INTO projects (id, name, root_path, created_at, sandbox) VALUES (?,?,?,?,?)').run('p-null', 'Def', '/tmp/def', 3, null);

      runMigrations(db, migrations);

      expect(versions(db)).toContain(14);
      expect(col(db)).toMatchObject({ type: 'TEXT', notnull: 0, dflt_value: null });
      const rows = db.prepare('SELECT id, sandbox, sandbox_custom FROM projects ORDER BY created_at').all();
      expect(rows).toEqual([
        { id: 'p-on', sandbox: 'on', sandbox_custom: null },
        { id: 'p-off', sandbox: 'off', sandbox_custom: null },
        { id: 'p-null', sandbox: null, sandbox_custom: null },
      ]);
    });
  });

  describe('016 handoffs.error', () => {
    it('adds nullable TEXT error column to handoffs', () => {
      const db = fresh();
      const info = db.prepare('PRAGMA table_info(handoffs)').all() as { name: string; type: string; notnull: number; dflt_value: string | null }[];
      expect(info.find((c) => c.name === 'error')).toMatchObject({ type: 'TEXT', notnull: 0, dflt_value: null });
    });
  });
});
