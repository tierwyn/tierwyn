import type { Database } from 'better-sqlite3';
import { providerForModel } from '../../adapters/grok-build/modelsProbe.js';

/**
 * 009: the Cursor and Grok CLIs merged into one binary, driven by `grok-build`.
 * The `cursor` agent is retired: its model rows and every stored `cursor:<slug>`
 * profile id move to `grok-build:<model>`. Idempotent (a re-run finds nothing).
 *
 * Old cursor slugs encoded effort/speed as suffixes (`cursor-grok-4.6-high`,
 * `grok-4.7-medium-fast`); grok-build models carry effort separately, so the
 * suffix is stripped and, where a conversation has no effort yet, it becomes
 * `conversations.effort`.
 */

const OLD = 'cursor';
const NEW = 'grok-build';
const FALLBACK_MODEL = 'grok-4.6';
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const EFFORT_SUFFIX = new RegExp(`-(${EFFORTS.join('|')})$`);

export interface CursorSlugMapping { model: string; effort?: string }

/** Pure: cursor model slug → grok-build model name (+ effort). `known` = existing grok-build models. */
export function mapCursorSlug(slug: string, known: ReadonlySet<string>): CursorSlugMapping {
  let s = slug.replace(/^cursor-/, '');
  let effort: string | undefined;
  const tryHit = (c: string): boolean => known.has(c);
  if (tryHit(s)) return { model: s };
  s = s.replace(/-fast$/, '');
  if (tryHit(s)) return { model: s };
  const m = EFFORT_SUFFIX.exec(s);
  if (m) { effort = m[1]; s = s.slice(0, m.index); }
  s = s.replace(/-thinking$/, '');
  s = s.replace(/-fast$/, '');
  if (tryHit(s)) return { model: s, ...(effort ? { effort } : {}) };
  // Unknown model: keep the (cleaned) name when it looks like a real model id —
  // discovery lists it on the next pass, and the row is created below so FKs hold.
  // Otherwise fall back to the default grok model.
  return /^[a-z0-9][a-z0-9._-]*$/.test(s) && providerForModel(s) !== 'unknown'
    ? { model: s, ...(effort ? { effort } : {}) }
    : { model: FALLBACK_MODEL, ...(effort ? { effort } : {}) };
}

const PROFILE_TABLES: Array<[string, string]> = [
  ['handoffs', 'from_profile_id'], ['handoffs', 'to_profile_id'],
  ['spawn_edges', 'profile_id'], ['spawn_requests', 'profile_id'],
  ['schedule_jobs', 'profile_id'], ['draft_prompts', 'profile_id'],
  ['draft_prompts', 'auto_send_profile_id'], ['conversation_timers', 'profile_id'],
  ['super_agents', 'profile_id'], ['super_work_requests', 'profile_id'],
];

function hasTable(db: Database, t: string): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(t);
}

export function unifyCursorIntoGrokBuild(db: Database): void {
  const oldIds = new Set<string>();
  const collect = (sql: string) => { for (const r of db.prepare(sql).all() as { v: string }[]) oldIds.add(r.v); };
  collect(`SELECT id AS v FROM agent_models WHERE agent_id = '${OLD}'`);
  collect(`SELECT agent_model_id AS v FROM sessions WHERE agent_model_id LIKE '${OLD}:%'`);
  collect(`SELECT agent_model_id AS v FROM events WHERE agent_model_id LIKE '${OLD}:%'`);
  for (const [t, c] of PROFILE_TABLES) {
    if (hasTable(db, t)) collect(`SELECT DISTINCT ${c} AS v FROM ${t} WHERE ${c} LIKE '${OLD}:%'`);
  }

  const known = new Set(
    (db.prepare('SELECT model_name FROM agent_models WHERE agent_id = ?').all(NEW) as { model_name: string }[])
      .map((r) => r.model_name),
  );
  const map = new Map<string, CursorSlugMapping & { id: string }>();
  for (const old of oldIds) {
    const m = mapCursorSlug(old.slice(OLD.length + 1), known);
    map.set(old, { ...m, id: `${NEW}:${m.model}` });
  }
  const remapId = (id: string): string | null => {
    if (!id.startsWith(`${OLD}:`)) return null;
    const hit = map.get(id);
    if (hit) return hit.id;
    const m = mapCursorSlug(id.slice(OLD.length + 1), known);
    return `${NEW}:${m.model}`;
  };

  // 1. Target agent + model rows (FKs on sessions/events need them to exist).
  if (map.size > 0 || db.prepare('SELECT 1 FROM agents WHERE id = ?').get(OLD)) {
    const oldAgent = db.prepare('SELECT * FROM agents WHERE id = ?').get(OLD) as { label?: string; enabled_flag?: number; created_at?: number } | undefined;
    if (!db.prepare('SELECT 1 FROM agents WHERE id = ?').get(NEW)) {
      db.prepare(`INSERT INTO agents (id, type, label, description, env_vars, created_at, enabled_flag)
                  VALUES (?, ?, 'Grok Build', '', '{}', ?, ?)`)
        .run(NEW, NEW, oldAgent?.created_at ?? Date.now(), oldAgent?.enabled_flag ?? 0);
    }
  }
  const insModel = db.prepare(
    `INSERT OR IGNORE INTO agent_models
       (id, agent_id, model_name, label, provider, vision_flag, steer_flag, enabled_flag, description, created_at, source, context_window)
     VALUES (?, ?, ?, ?, ?, 1, 1, ?, '', ?, 'discovered', ?)`,
  );
  for (const [old, m] of map) {
    const row = db.prepare('SELECT enabled_flag, context_window FROM agent_models WHERE id = ?').get(old) as
      { enabled_flag: number; context_window: number | null } | undefined;
    insModel.run(m.id, NEW, m.model, `Grok Build · ${m.model}`, providerForModel(m.model),
      row?.enabled_flag ?? 1, Date.now(), row?.context_window ?? null);
  }

  // 2. Re-point references.
  const upd = (t: string, c: string) => {
    const stmt = db.prepare(`UPDATE ${t} SET ${c} = ? WHERE ${c} = ?`);
    for (const [old, m] of map) stmt.run(m.id, old);
  };
  upd('sessions', 'agent_model_id');
  upd('events', 'agent_model_id');
  for (const [t, c] of PROFILE_TABLES) if (hasTable(db, t)) upd(t, c);
  db.prepare(`UPDATE sessions SET agent_id = ? WHERE agent_id = ?`).run(NEW, OLD);
  if (hasTable(db, 'btw_queries')) db.prepare(`UPDATE btw_queries SET agent_id = ? WHERE agent_id = ?`).run(NEW, OLD);

  // 3. Effort carried by the old slug → conversations without one.
  const effortStmt = db.prepare(
    `UPDATE conversations SET effort = ? WHERE effort IS NULL AND id IN
       (SELECT conversation_id FROM sessions WHERE agent_model_id = ?)`,
  );
  for (const m of map.values()) if (m.effort) effortStmt.run(m.effort, m.id);

  // 4. Per-model overrides, commands, model + agent rows.
  if (hasTable(db, 'agent_model_overrides')) {
    const rows = db.prepare('SELECT model_name FROM agent_model_overrides WHERE agent_id = ?').all(OLD) as { model_name: string }[];
    for (const r of rows) {
      const target = mapCursorSlug(r.model_name, known).model;
      db.prepare('UPDATE OR IGNORE agent_model_overrides SET agent_id = ?, model_name = ? WHERE agent_id = ? AND model_name = ?')
        .run(NEW, target, OLD, r.model_name);
    }
    db.prepare('DELETE FROM agent_model_overrides WHERE agent_id = ?').run(OLD);
  }
  db.prepare('DELETE FROM agent_commands WHERE agent_id = ?').run(OLD);
  db.prepare('DELETE FROM agent_models WHERE agent_id = ?').run(OLD);
  db.prepare('DELETE FROM agents WHERE id = ?').run(OLD);

  // 5. JSON columns / settings rows.
  if (hasTable(db, 'mcp_servers')) {
    const rows = db.prepare('SELECT id, agent_types FROM mcp_servers WHERE agent_types LIKE ?').all('%"cursor"%') as { id: string; agent_types: string }[];
    for (const r of rows) {
      try {
        const arr = JSON.parse(r.agent_types) as unknown;
        if (!Array.isArray(arr)) continue;
        const next = [...new Set(arr.map((a) => (a === OLD ? NEW : a)))];
        db.prepare('UPDATE mcp_servers SET agent_types = ? WHERE id = ?').run(JSON.stringify(next), r.id);
      } catch { /* leave malformed row alone */ }
    }
  }
  const walk = (v: unknown, key?: string): unknown => {
    if (typeof v === 'string') {
      const id = remapId(v);
      if (id) return id;
      if (v === OLD && key && /agent|type/i.test(key)) return NEW;
      return v;
    }
    if (Array.isArray(v)) return v.map((x) => walk(x, key));
    if (v && typeof v === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) out[k] = walk(x, k);
      return out;
    }
    return v;
  };
  const jsonRows: Array<{ table: string; key: string; col: string; sel: string }> = [
    { table: 'settings', key: 'key', col: 'value', sel: "SELECT key AS k, value AS v FROM settings WHERE value LIKE '%cursor%'" },
    { table: 'remote_hosts', key: 'id', col: 'agent_selection', sel: "SELECT id AS k, agent_selection AS v FROM remote_hosts WHERE agent_selection LIKE '%cursor%'" },
  ];
  for (const j of jsonRows) {
    if (!hasTable(db, j.table)) continue;
    for (const r of db.prepare(j.sel).all() as { k: string; v: string }[]) {
      let doc: unknown;
      try { doc = JSON.parse(r.v); } catch { continue; }
      let next = walk(doc) as Record<string, unknown>;
      if (j.table === 'remote_hosts' && next && typeof next === 'object') next = mergeHostSelection(next);
      const out = JSON.stringify(next);
      if (out !== JSON.stringify(doc)) {
        db.prepare(`UPDATE ${j.table} SET ${j.col} = ? WHERE ${j.key} = ?`).run(out, r.k);
        console.log(`[Tierwyn] migration 9: remapped cursor ids in ${j.table}.${j.col} (${r.k})`);
      }
    }
  }
  if (map.size > 0) {
    console.log(`[Tierwyn] migration 9: cursor → grok-build: ${[...map].map(([o, m]) => `${o}→${m.id}${m.effort ? `@${m.effort}` : ''}`).join(', ')}`);
  }
}

/** `{ agents: ['cursor', …], profiles: { cursor: [ids], 'grok-build': [ids] } }` → one grok-build entry. */
function mergeHostSelection(sel: Record<string, unknown>): Record<string, unknown> {
  const out = { ...sel };
  if (Array.isArray(out.agents)) out.agents = [...new Set((out.agents as unknown[]).map((a) => (a === OLD ? NEW : a)))];
  const profiles = out.profiles;
  if (profiles && typeof profiles === 'object' && !Array.isArray(profiles) && OLD in (profiles as object)) {
    const p = { ...(profiles as Record<string, unknown>) };
    const merged = [...(Array.isArray(p[NEW]) ? p[NEW] as unknown[] : []), ...(Array.isArray(p[OLD]) ? p[OLD] as unknown[] : [])];
    delete p[OLD];
    p[NEW] = [...new Set(merged)];
    out.profiles = p;
  }
  return out;
}
