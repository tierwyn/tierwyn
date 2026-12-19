import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { runMigrations } from '../migrate.js';
import { migrations } from './index.js';
import { mapCursorSlug } from './009_unify_cursor_into_grok_build.js';

const known = new Set(['grok-4.7', 'grok-4.6', 'grok-4.5']);

describe('mapCursorSlug', () => {
  it('maps known cursor slugs', () => {
    expect(mapCursorSlug('cursor-grok-4.6-high', known)).toEqual({ model: 'grok-4.6', effort: 'high' });
    expect(mapCursorSlug('cursor-grok-4.5-low', known)).toEqual({ model: 'grok-4.5', effort: 'low' });
    expect(mapCursorSlug('grok-4.7-medium', known)).toEqual({ model: 'grok-4.7', effort: 'medium' });
    expect(mapCursorSlug('grok-4.7-medium-fast', known)).toEqual({ model: 'grok-4.7', effort: 'medium' });
    expect(mapCursorSlug('composer-2.5', known)).toEqual({ model: 'composer-2.5' });
    expect(mapCursorSlug('claude-opus-4-8-thinking-high', known)).toEqual({ model: 'claude-opus-4-8', effort: 'high' });
    expect(mapCursorSlug('weird_thing', known)).toEqual({ model: 'grok-4.6' });
  });
});

describe('migration 9 (cursor → grok-build)', () => {
  function fixture() {
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    runMigrations(db, migrations.filter((m) => m.version <= 8));
    const now = 1;
    db.prepare("INSERT INTO agents (id,type,label,created_at) VALUES ('cursor','cursor','Cursor',?)").run(now);
    db.prepare("INSERT INTO agents (id,type,label,created_at) VALUES ('grok-build','grok-build','Grok Build',?)").run(now);
    const m = db.prepare("INSERT INTO agent_models (id,agent_id,model_name,label,created_at) VALUES (?,?,?,?,?)");
    m.run('cursor:cursor-grok-4.6-high', 'cursor', 'cursor-grok-4.6-high', 'Cursor · Grok 4.6 High', now);
    m.run('cursor:composer-2.5', 'cursor', 'composer-2.5', 'Cursor · Composer', now);
    m.run('grok-build:grok-4.6', 'grok-build', 'grok-4.6', 'Grok Build · Grok 4.6', now);
    db.prepare("INSERT INTO projects (id,name,root_path,created_at) VALUES ('p','P','/tmp',?)").run(now);
    db.prepare("INSERT INTO conversations (id,project_id,title,created_at,updated_at) VALUES ('c','p','T',?,?)").run(now, now);
    db.prepare("INSERT INTO sessions (id,conversation_id,agent_id,agent_model_id,native_session_id,created_at,updated_at) VALUES ('s','c','cursor','cursor:cursor-grok-4.6-high','nat',?,?)").run(now, now);
    db.prepare("INSERT INTO settings (key,value) VALUES ('templates', ?)").run(JSON.stringify({ roster: [{ profileId: 'cursor:composer-2.5', agentType: 'cursor' }, { profileId: 'claude-code:x' }] }));
    db.prepare("INSERT INTO settings (key,value) VALUES ('notes', ?)").run('cursor: pointer text');
    return db;
  }

  it('remaps rows, references, effort and JSON; is idempotent', () => {
    const db = fixture();
    runMigrations(db, migrations);
    expect(db.prepare("SELECT 1 FROM agents WHERE id='cursor'").get()).toBeUndefined();
    expect(db.prepare("SELECT COUNT(*) c FROM agent_models WHERE agent_id='cursor'").get()).toEqual({ c: 0 });
    const s = db.prepare("SELECT agent_id, agent_model_id, native_session_id FROM sessions WHERE id='s'").get();
    expect(s).toEqual({ agent_id: 'grok-build', agent_model_id: 'grok-build:grok-4.6', native_session_id: 'nat' });
    expect(db.prepare("SELECT effort FROM conversations WHERE id='c'").get()).toEqual({ effort: 'high' });
    expect(db.prepare("SELECT id FROM agent_models WHERE id='grok-build:composer-2.5'").get()).toBeTruthy();
    const tpl = JSON.parse((db.prepare("SELECT value FROM settings WHERE key='templates'").get() as { value: string }).value);
    expect(tpl.roster[0]).toEqual({ profileId: 'grok-build:composer-2.5', agentType: 'grok-build' });
    expect(tpl.roster[1].profileId).toBe('claude-code:x');
    expect(db.prepare("SELECT value FROM settings WHERE key='notes'").get()).toEqual({ value: 'cursor: pointer text' });
    // second run is a no-op
    const before = JSON.stringify(db.prepare('SELECT * FROM agent_models ORDER BY id').all());
    db.prepare('DELETE FROM schema_migrations WHERE version = 9').run();
    runMigrations(db, migrations);
    expect(JSON.stringify(db.prepare('SELECT * FROM agent_models ORDER BY id').all())).toBe(before);
  });

  it('is a no-op on a DB with no cursor rows', () => {
    const db = new Database(':memory:');
    runMigrations(db, migrations);
    expect(db.prepare('SELECT COUNT(*) c FROM agents').get()).toEqual({ c: 0 });
  });
});
