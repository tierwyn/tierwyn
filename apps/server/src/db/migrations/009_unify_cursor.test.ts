import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { runMigrations } from '../migrate.js';
import { migrations } from './index.js';
import { mapCursorSlug } from './009_unify_cursor_into_grok_build.js';

describe('mapCursorSlug', () => {
  it('maps cursor slugs onto real unified ids and carries effort', () => {
    expect(mapCursorSlug('cursor-grok-4.6-high')).toEqual({ model: 'grok-4.6', effort: 'high' });
    expect(mapCursorSlug('cursor-grok-4.5-low')).toEqual({ model: 'grok-4.5', effort: 'low' });
    expect(mapCursorSlug('grok-4.7-medium')).toEqual({ model: 'grok-4.7', effort: 'medium' });
    expect(mapCursorSlug('grok-4.7-medium-fast')).toEqual({ model: 'grok-4.7', effort: 'medium', fast: true });
    expect(mapCursorSlug('composer-2.5')).toEqual({ model: 'composer-2.5' });
    expect(mapCursorSlug('composer-2.5-fast')).toEqual({ model: 'composer-2.5', fast: true });
    // -thinking before the effort suffix, and old Cursor naming
    expect(mapCursorSlug('claude-4.6-opus-high-thinking')).toEqual({ model: 'claude-opus-4-6', effort: 'high' });
    expect(mapCursorSlug('claude-4.5-opus-medium-thinking')).toEqual({ model: 'claude-opus-4-5', effort: 'medium' });
    expect(mapCursorSlug('claude-4.6-sonnet-max')).toEqual({ model: 'claude-sonnet-4-6', effort: 'max' });
    expect(mapCursorSlug('claude-opus-5-medium')).toEqual({ model: 'claude-opus-5', effort: 'medium' });
    expect(mapCursorSlug('gpt-5.5-extra-high')).toEqual({ model: 'gpt-5.5', effort: 'xhigh' });
    expect(mapCursorSlug('gpt-5.4-none')).toEqual({ model: 'gpt-5.4', effort: 'low' });
    expect(mapCursorSlug('gpt-5.3-codex-high')).toEqual({ model: 'gpt-5.3-codex', effort: 'high' });
  });
  it('never invents a model: unknown / auto fall back to the default', () => {
    expect(mapCursorSlug('auto')).toEqual({ model: 'grok-4.6', fallback: true });
    expect(mapCursorSlug('claude-9.9-opus-high')).toEqual({ model: 'grok-4.6', fallback: true, effort: 'high' });
    expect(mapCursorSlug('weird_thing')).toEqual({ model: 'grok-4.6', fallback: true });
  });
});

describe('migration 9 (cursor → grok-build)', () => {
  function fixture() {
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    runMigrations(db, migrations.filter((m) => m.version <= 8));
    db.prepare("INSERT INTO agents (id,type,label,created_at) VALUES ('cursor','cursor','Cursor',1)").run();
    db.prepare("INSERT INTO agents (id,type,label,created_at) VALUES ('grok-build','grok-build','Grok Build',1)").run();
    const m = db.prepare("INSERT INTO agent_models (id,agent_id,model_name,label,created_at,enabled_flag) VALUES (?,?,?,?,1,?)");
    // three cursor slugs collapse onto grok-build:grok-4.5 with different efforts
    m.run('cursor:cursor-grok-4.5-low', 'cursor', 'cursor-grok-4.5-low', 'x', 1);
    m.run('cursor:cursor-grok-4.5-high', 'cursor', 'cursor-grok-4.5-high', 'x', 0);
    m.run('cursor:grok-4.5-fast-xhigh', 'cursor', 'grok-4.5-fast-xhigh', 'x', 1);
    m.run('cursor:composer-2.5-fast', 'cursor', 'composer-2.5-fast', 'x', 1);
    m.run('grok-build:grok-4.5', 'grok-build', 'grok-4.5', 'x', 1);
    db.prepare("INSERT INTO projects (id,name,root_path,created_at) VALUES ('p','P','/tmp',1)").run();
    const conv = db.prepare("INSERT INTO conversations (id,project_id,title,created_at,updated_at,effort) VALUES (?,?,'T',1,1,?)");
    conv.run('c-cursor-low', 'p', null);       // newest cursor session is -low
    conv.run('c-cursor-multi', 'p', null);     // used high, then low (newest) → low
    conv.run('c-native', 'p', null);           // pure grok-build:grok-4.5, never cursor
    conv.run('c-has-effort', 'p', 'max');      // operator choice must stay
    conv.run('c-mixed', 'p', null);            // cursor high, then newer native grok-build → keeps cursor high
    const s = db.prepare("INSERT INTO sessions (id,conversation_id,agent_id,agent_model_id,native_session_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?)");
    s.run('s1', 'c-cursor-low', 'cursor', 'cursor:cursor-grok-4.5-low', 'nat', 10, 10);
    s.run('s2a', 'c-cursor-multi', 'cursor', 'cursor:cursor-grok-4.5-high', 'n', 10, 10);
    s.run('s2b', 'c-cursor-multi', 'cursor', 'cursor:cursor-grok-4.5-low', 'n', 20, 20);
    s.run('s3', 'c-native', 'grok-build', 'grok-build:grok-4.5', 'n', 10, 10);
    s.run('s4', 'c-has-effort', 'cursor', 'cursor:grok-4.5-fast-xhigh', 'n', 10, 10);
    s.run('s5a', 'c-mixed', 'cursor', 'cursor:cursor-grok-4.5-high', 'n', 10, 10);
    s.run('s5b', 'c-mixed', 'grok-build', 'grok-build:grok-4.5', 'n', 20, 20);
    const set = db.prepare("INSERT OR REPLACE INTO settings (key,value) VALUES (?, ?)");
    set.run('spawn_templates', JSON.stringify([{ name: 't', roles: [
      { role: 'Cursor Grok 4.5 low', profileId: 'cursor:cursor-grok-4.5-low', when: 'cursor: only when asked' },
      { role: 'C', profileId: 'cursor:composer-2.5-fast', when: 'x', effort: 'high' },
    ] }]));
    set.run('compaction', JSON.stringify({ preferredProfileId: 'cursor:composer-2.5-fast', note: 'cursor:Write tersely', agentType: 'cursor' }));
    set.run('agent_versions', JSON.stringify({ cursor: { v: '1' }, pi: { v: '2' } }));
    set.run('sandbox', JSON.stringify({ global: {}, defaults: [
      { hostId: '*', agentType: 'cursor', x: 1 }, { hostId: '*', agentType: 'grok-build', x: 2 },
    ] }));
    db.prepare("INSERT INTO conversation_timers (id,conversation_id,prompt,profile_id,fire_at_ms,created_at) VALUES ('t1','c-native','p','cursor:cursor-grok-4.5-low',1,1)").run();
    db.prepare("INSERT INTO memories (project_id,kind,text,created_at,created_by_agent) VALUES ('p','fact','t',1,'cursor:foo')").run();
    return db;
  }

  it('collapsing models: effort comes from the old ids of cursor conversations only', () => {
    const db = fixture();
    runMigrations(db, migrations);
    const eff = Object.fromEntries((db.prepare('SELECT id, effort FROM conversations').all() as { id: string; effort: string | null }[]).map((r) => [r.id, r.effort]));
    expect(eff).toEqual({
      'c-cursor-low': 'low', 'c-cursor-multi': 'low', 'c-native': null, 'c-has-effort': 'max', 'c-mixed': 'high',
    });
    expect(db.prepare("SELECT effort FROM conversation_timers WHERE id='t1'").get()).toEqual({ effort: 'low' });
  });

  it('remaps rows and references; keeps free text; carries role effort; dedupes; leftovers', () => {
    const db = fixture();
    runMigrations(db, migrations);
    expect(db.prepare("SELECT 1 FROM agents WHERE id='cursor'").get()).toBeUndefined();
    expect(db.prepare("SELECT agent_id, agent_model_id FROM sessions WHERE id='s1'").get()).toEqual({ agent_id: 'grok-build', agent_model_id: 'grok-build:grok-4.5' });
    expect(db.prepare("SELECT enabled_flag FROM agent_models WHERE id='grok-build:composer-2.5'").get()).toEqual({ enabled_flag: 1 });
    // only referenced, real models were created
    expect((db.prepare("SELECT id FROM agent_models WHERE agent_id='grok-build' ORDER BY id").all() as { id: string }[]).map((r) => r.id))
      .toEqual(['grok-build:composer-2.5', 'grok-build:grok-4.5']);
    const tpl = JSON.parse((db.prepare("SELECT value FROM settings WHERE key='spawn_templates'").get() as { value: string }).value);
    expect(tpl[0].roles[0]).toEqual({ role: 'Cursor Grok 4.5 low', profileId: 'grok-build:grok-4.5', when: 'cursor: only when asked', effort: 'low' });
    expect(tpl[0].roles[1].effort).toBe('high'); // explicit role effort untouched
    const comp = JSON.parse((db.prepare("SELECT value FROM settings WHERE key='compaction'").get() as { value: string }).value);
    expect(comp).toEqual({ preferredProfileId: 'grok-build:composer-2.5', note: 'cursor:Write tersely', agentType: 'grok-build' });
    expect(JSON.parse((db.prepare("SELECT value FROM settings WHERE key='agent_versions'").get() as { value: string }).value)).toEqual({ pi: { v: '2' } });
    const sb = JSON.parse((db.prepare("SELECT value FROM settings WHERE key='sandbox'").get() as { value: string }).value);
    expect(sb.defaults).toEqual([{ hostId: '*', agentType: 'grok-build', x: 2 }]);
    expect(db.prepare("SELECT created_by_agent FROM memories WHERE project_id='p'").get()).toEqual({ created_by_agent: 'grok-build:foo' });
  });

  it('is idempotent and a no-op on a DB with no cursor rows', () => {
    const db = fixture();
    runMigrations(db, migrations);
    const before = JSON.stringify([db.prepare('SELECT * FROM agent_models ORDER BY id').all(), db.prepare('SELECT * FROM conversations ORDER BY id').all()]);
    db.prepare('DELETE FROM schema_migrations WHERE version = 9').run();
    runMigrations(db, migrations);
    expect(JSON.stringify([db.prepare('SELECT * FROM agent_models ORDER BY id').all(), db.prepare('SELECT * FROM conversations ORDER BY id').all()])).toBe(before);
    const clean = new Database(':memory:');
    runMigrations(clean, migrations);
    expect(clean.prepare('SELECT COUNT(*) c FROM agents').get()).toEqual({ c: 0 });
  });
});
