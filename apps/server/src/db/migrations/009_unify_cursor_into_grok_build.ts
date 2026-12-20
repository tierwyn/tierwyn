import type { Database } from 'better-sqlite3';

/**
 * 009: the Cursor and Grok CLIs merged into one binary, driven by `grok-build`.
 * The `cursor` agent is retired: its model rows and every stored `cursor:<slug>`
 * profile id move to `grok-build:<model>`. Idempotent (a re-run finds nothing).
 *
 * Self-contained on purpose: nothing here imports adapter code, so later edits to
 * the adapter cannot change what an unapplied migration does. The provider table
 * and the model list below are frozen copies (unified CLI, 2026-12).
 *
 * Old cursor slugs encoded effort/speed as suffixes (`cursor-grok-4.6-high`,
 * `grok-4.7-medium-fast`, `claude-4.6-opus-high-thinking`). grok-build models
 * carry effort separately, so the suffix is stripped and the effort is carried to
 * the rows that have somewhere to keep it (conversations.effort, timers.effort,
 * spawn-template role.effort). Lost: effort on schedule_jobs/drafts/handoffs
 * (no column) and the `-fast` speed option (not wired; see grok-build adapter).
 */

const OLD = 'cursor';
const NEW = 'grok-build';
const FALLBACK_MODEL = 'grok-4.6';

/** Model ids the unified CLI lists today. Anything else falls back instead of inventing a row. */
const KNOWN_MODELS = new Set([
  'grok-4.7', 'grok-4.6', 'grok-4.5', 'composer-2.5',
  'claude-opus-5-5', 'claude-opus-5', 'claude-opus-4-8', 'claude-opus-4-7', 'claude-opus-4-6', 'claude-opus-4-5',
  'claude-sonnet-5-5', 'claude-sonnet-5', 'claude-sonnet-4-6', 'claude-sonnet-4',
  'claude-haiku-5-5', 'claude-haiku-4-5', 'claude-fable-5-2', 'claude-fable-5-1', 'claude-fable-5',
  'gemini-4-neon', 'gemini-4-carbon', 'gemini-4-hydrogen', 'gemini-4-argon', 'gemini-helium',
  'gemini-3.8-flash', 'gemini-3.5-flash', 'gemini-3.1-pro', 'gemini-3-flash', 'gemini-2.5-flash',
  'gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6-astra', 'gpt-6.2-sol', 'gpt-6.1-sol', 'gpt-6-sol',
  'gpt-6.1-terra', 'gpt-6-luna', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna',
  'gpt-5.5', 'gpt-5.4', 'gpt-5.4-mini', 'gpt-5.4-nano', 'gpt-5.3-codex', 'gpt-5.2', 'gpt-5.1',
  'muse-spark-1.3', 'muse-wonder-1.0', 'muse-ember-1.1',
]);

const PROVIDER_PREFIXES: Array<[string, string]> = [
  ['grok', 'xai'], ['claude', 'anthropic'], ['gemini', 'google'], ['gpt', 'openai'],
  ['composer', 'cursor'], ['muse', 'meta'],
];
function providerOf(model: string): string {
  return PROVIDER_PREFIXES.find(([p]) => model.startsWith(p))?.[1] ?? 'unknown';
}

const EFFORT_WORDS: Record<string, string> = {
  low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max',
  'extra-high': 'xhigh', extra: 'xhigh', none: 'low', minimal: 'low',
};
// Longest alternatives first so `extra-high` wins over `high`.
const SUFFIX = /-(thinking|fast|extra-high|xhigh|extra|medium|minimal|high|none|low|max)$/;

export interface CursorSlugMapping { model: string; effort?: string; fast?: boolean; fallback?: boolean }

/** Pure: cursor model slug (`cursor:` prefix already removed) → grok-build model (+ effort). */
export function mapCursorSlug(slug: string, available: ReadonlySet<string> = KNOWN_MODELS): CursorSlugMapping {
  let s = slug.toLowerCase().replace(/^cursor-/, '');
  if (s === 'auto' || s === 'default') return { model: FALLBACK_MODEL, fallback: true };
  if (available.has(s)) return { model: s };
  let effort: string | undefined;
  let fast = false;
  for (;;) {
    const m = SUFFIX.exec(s);
    if (!m) break;
    s = s.slice(0, m.index);
    if (m[1] === 'thinking') continue;
    if (m[1] === 'fast') { fast = true; continue; }
    effort ??= EFFORT_WORDS[m[1]!];
  }
  // Old Cursor naming: claude-4.6-opus → claude-opus-4-6.
  const c = /^claude-(\d+(?:\.\d+)?)-(opus|sonnet|haiku)$/.exec(s);
  if (c) s = `claude-${c[2]}-${c[1]!.replace('.', '-')}`;
  const out: CursorSlugMapping = available.has(s)
    ? { model: s }
    : { model: FALLBACK_MODEL, fallback: true };
  if (effort) out.effort = effort;
  if (fast) out.fast = true;
  return out;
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

/** Exact stored profile id shape; free text ("cursor: only when asked") never matches. */
const PROFILE_ID_RE = /^cursor:[A-Za-z0-9._~/-]+$/;
const PROFILE_KEY_RE = /profileid$/i;
const AGENT_KEY_RE = /^(agentType|agent|agentId)$/;

export function unifyCursorIntoGrokBuild(db: Database): void {
  // ── 1. Collect every old id and its mapping against current + known models.
  const oldIds = new Set<string>();
  const collect = (sql: string) => { for (const r of db.prepare(sql).all() as { v: string }[]) oldIds.add(r.v); };
  collect(`SELECT id AS v FROM agent_models WHERE agent_id = '${OLD}'`);
  collect(`SELECT DISTINCT agent_model_id AS v FROM sessions WHERE agent_model_id LIKE '${OLD}:%'`);
  collect(`SELECT DISTINCT agent_model_id AS v FROM events WHERE agent_model_id LIKE '${OLD}:%'`);
  for (const [t, c] of PROFILE_TABLES) {
    if (hasTable(db, t)) collect(`SELECT DISTINCT ${c} AS v FROM ${t} WHERE ${c} LIKE '${OLD}:%'`);
  }
  const available = new Set(KNOWN_MODELS);
  for (const r of db.prepare('SELECT model_name FROM agent_models WHERE agent_id = ?').all(NEW) as { model_name: string }[]) {
    available.add(r.model_name);
  }
  const map = new Map<string, CursorSlugMapping & { id: string }>();
  for (const old of oldIds) {
    const m = mapCursorSlug(old.slice(OLD.length + 1), available);
    map.set(old, { ...m, id: `${NEW}:${m.model}` });
  }
  const remapId = (id: string): string | null => map.get(id)?.id ?? null;

  // ── 2. Effort per conversation from the OLD ids, before anything is re-pointed.
  //    Newest cursor session wins; only conversations that really used a cursor model.
  const convEffort = new Map<string, string>();
  for (const r of db.prepare(
    `SELECT conversation_id AS c, agent_model_id AS m FROM sessions
      WHERE agent_model_id LIKE '${OLD}:%' ORDER BY created_at ASC, rowid ASC`,
  ).all() as { c: string; m: string }[]) {
    const e = map.get(r.m)?.effort;
    if (e) convEffort.set(r.c, e); else convEffort.delete(r.c);
  }
  const timerEffort = new Map<string, string>();
  if (hasTable(db, 'conversation_timers')) {
    for (const r of db.prepare(`SELECT id, profile_id AS p FROM conversation_timers WHERE profile_id LIKE '${OLD}:%' AND effort IS NULL`).all() as { id: string; p: string }[]) {
      const e = map.get(r.p)?.effort;
      if (e) timerEffort.set(r.id, e);
    }
  }

  // ── 3. Target agent + model rows (only for ids something references).
  if (map.size > 0 || db.prepare('SELECT 1 FROM agents WHERE id = ?').get(OLD)) {
    const oldAgent = db.prepare('SELECT enabled_flag, created_at FROM agents WHERE id = ?').get(OLD) as { enabled_flag?: number; created_at?: number } | undefined;
    if (!db.prepare('SELECT 1 FROM agents WHERE id = ?').get(NEW)) {
      db.prepare(`INSERT INTO agents (id, type, label, description, env_vars, created_at, enabled_flag)
                  VALUES (?, ?, 'Grok Build', '', '{}', ?, ?)`)
        .run(NEW, NEW, oldAgent?.created_at ?? Date.now(), oldAgent?.enabled_flag ?? 0);
    }
  }
  const enabledFor = new Map<string, number>();
  for (const [old, m] of map) {
    const row = db.prepare('SELECT enabled_flag FROM agent_models WHERE id = ?').get(old) as { enabled_flag: number } | undefined;
    enabledFor.set(m.id, Math.max(enabledFor.get(m.id) ?? 0, row?.enabled_flag ?? 1));
  }
  const insModel = db.prepare(
    `INSERT OR IGNORE INTO agent_models
       (id, agent_id, model_name, label, provider, vision_flag, steer_flag, enabled_flag, description, created_at, source)
     VALUES (?, ?, ?, ?, ?, 1, 1, ?, '', ?, 'discovered')`,
  );
  const seen = new Set<string>();
  for (const m of map.values()) {
    if (seen.has(m.id)) continue;
    seen.add(m.id);
    insModel.run(m.id, NEW, m.model, `Grok Build · ${m.model}`, providerOf(m.model), enabledFor.get(m.id) ?? 1, Date.now());
  }

  // ── 4. Re-point references.
  const upd = (t: string, c: string) => {
    const stmt = db.prepare(`UPDATE ${t} SET ${c} = ? WHERE ${c} = ?`);
    for (const [old, m] of map) stmt.run(m.id, old);
  };
  upd('sessions', 'agent_model_id');
  upd('events', 'agent_model_id');
  for (const [t, c] of PROFILE_TABLES) if (hasTable(db, t)) upd(t, c);
  db.prepare(`UPDATE sessions SET agent_id = ? WHERE agent_id = ?`).run(NEW, OLD);
  if (hasTable(db, 'btw_queries')) db.prepare(`UPDATE btw_queries SET agent_id = ? WHERE agent_id = ?`).run(NEW, OLD);

  // ── 5. Effort carried by the old slugs.
  const setConv = db.prepare('UPDATE conversations SET effort = ? WHERE id = ? AND effort IS NULL');
  for (const [c, e] of convEffort) setConv.run(e, c);
  const setTimer = db.prepare('UPDATE conversation_timers SET effort = ? WHERE id = ? AND effort IS NULL');
  for (const [t, e] of timerEffort) setTimer.run(e, t);

  // ── 6. Overrides, commands, model + agent rows, leftovers.
  if (hasTable(db, 'agent_model_overrides')) {
    for (const r of db.prepare('SELECT model_name FROM agent_model_overrides WHERE agent_id = ?').all(OLD) as { model_name: string }[]) {
      const target = mapCursorSlug(r.model_name, available).model;
      db.prepare('UPDATE OR IGNORE agent_model_overrides SET agent_id = ?, model_name = ? WHERE agent_id = ? AND model_name = ?')
        .run(NEW, target, OLD, r.model_name);
    }
    db.prepare('DELETE FROM agent_model_overrides WHERE agent_id = ?').run(OLD);
  }
  db.prepare('DELETE FROM agent_commands WHERE agent_id = ?').run(OLD);
  db.prepare('DELETE FROM agent_models WHERE agent_id = ?').run(OLD);
  db.prepare('DELETE FROM agents WHERE id = ?').run(OLD);
  if (hasTable(db, 'memories')) {
    db.prepare(`UPDATE memories SET created_by_agent = '${NEW}:' || substr(created_by_agent, ${OLD.length + 2})
                WHERE created_by_agent LIKE '${OLD}:%'`).run();
  }
  if (hasTable(db, 'plugin_secrets')) {
    // Vault rows carry no AAD on the key, so a rename is safe. Existing grok-build rows win.
    db.prepare(`UPDATE OR IGNORE plugin_secrets SET key = 'env.${NEW}.' || substr(key, ${('env.' + OLD + '.').length + 1})
                WHERE plugin_id = 'tierwyn:agents' AND key LIKE 'env.${OLD}.%'`).run();
    db.prepare(`DELETE FROM plugin_secrets WHERE plugin_id = 'tierwyn:agents' AND key LIKE 'env.${OLD}.%'`).run();
  }
  const ver = db.prepare("SELECT value FROM settings WHERE key = 'agent_versions'").get() as { value: string } | undefined;
  if (ver) {
    try {
      const doc = JSON.parse(ver.value) as Record<string, unknown>;
      if (OLD in doc) { delete doc[OLD]; db.prepare("UPDATE settings SET value = ? WHERE key = 'agent_versions'").run(JSON.stringify(doc)); }
    } catch { /* leave malformed row alone */ }
  }

  // ── 7. JSON columns / settings rows.
  if (hasTable(db, 'mcp_servers')) {
    for (const r of db.prepare('SELECT id, agent_types FROM mcp_servers WHERE agent_types LIKE ?').all('%"cursor"%') as { id: string; agent_types: string }[]) {
      try {
        const arr = JSON.parse(r.agent_types) as unknown;
        if (!Array.isArray(arr)) continue;
        db.prepare('UPDATE mcp_servers SET agent_types = ? WHERE id = ?')
          .run(JSON.stringify([...new Set(arr.map((a) => (a === OLD ? NEW : a)))]), r.id);
      } catch { /* leave malformed row alone */ }
    }
  }
  const walk = (v: unknown, key?: string): unknown => {
    if (typeof v === 'string') {
      if (PROFILE_ID_RE.test(v) && (map.has(v) || (key !== undefined && PROFILE_KEY_RE.test(key)))) {
        return remapId(v) ?? `${NEW}:${mapCursorSlug(v.slice(OLD.length + 1), available).model}`;
      }
      if (v === OLD && key && AGENT_KEY_RE.test(key)) return NEW;
      return v;
    }
    if (Array.isArray(v)) return v.map((x) => walk(x, key));
    if (v && typeof v === 'object') {
      const src = v as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(src)) out[k] = walk(x, k);
      // Spawn-template role: keep the effort the old slug carried.
      if (typeof src.profileId === 'string' && out.profileId !== src.profileId && src.effort === undefined) {
        const e = map.get(src.profileId)?.effort;
        if (e) out.effort = e;
      }
      return out;
    }
    return v;
  };
  const jsonRows: Array<{ table: string; key: string; col: string; sel: string }> = [
    { table: 'settings', key: 'key', col: 'value', sel: "SELECT key AS k, value AS v FROM settings WHERE value LIKE '%cursor%' AND key <> 'agent_versions'" },
    { table: 'remote_hosts', key: 'id', col: 'agent_selection', sel: "SELECT id AS k, agent_selection AS v FROM remote_hosts WHERE agent_selection LIKE '%cursor%'" },
  ];
  for (const j of jsonRows) {
    if (!hasTable(db, j.table)) continue;
    for (const r of db.prepare(j.sel).all() as { k: string; v: string }[]) {
      let doc: unknown;
      try { doc = JSON.parse(r.v); } catch { continue; }
      let next = j.table === 'settings' && r.k === 'sandbox' ? walk(dedupeSandboxDefaults(doc as Record<string, unknown>)) : walk(doc);
      if (j.table === 'remote_hosts') next = mergeHostSelection(next as Record<string, unknown>, (id) => remapId(id) ?? `${NEW}:${mapCursorSlug(id.replace(/^cursor:/, ''), available).model}`);
      const out = JSON.stringify(next);
      if (out !== JSON.stringify(doc)) {
        db.prepare(`UPDATE ${j.table} SET ${j.col} = ? WHERE ${j.key} = ?`).run(out, r.k);
        console.log(`[Tierwyn] migration 9: remapped cursor ids in ${j.table}.${j.col} (${r.k})`);
      }
    }
  }
  if (map.size > 0) {
    const fb = [...map].filter(([, m]) => m.fallback).map(([o]) => o);
    console.log(`[Tierwyn] migration 9: cursor → grok-build: ${map.size} ids remapped`
      + (fb.length ? `; ${fb.length} fell back to ${NEW}:${FALLBACK_MODEL} (${fb.slice(0, 8).join(', ')}${fb.length > 8 ? ', …' : ''})` : ''));
  }
}

/** `/settings/sandbox` defaults are unique per (hostId, agentType); a cursor row next to a grok-build row would 400 on save. */
function dedupeSandboxDefaults(doc: Record<string, unknown>): Record<string, unknown> {
  if (!doc || !Array.isArray(doc.defaults)) return doc;
  const seen = new Set<string>();
  const rows = (doc.defaults as Array<Record<string, unknown>>);
  // Rows that were already grok-build win over the migrated ones (they sit anywhere in the array).
  // Runs BEFORE the walk renames cursor → grok-build, so the two are still distinguishable.
  const key = (r: Record<string, unknown>) => `${String(r.hostId)}\u0000${r.agentType === OLD ? NEW : String(r.agentType)}`;
  const out: Array<Record<string, unknown>> = [];
  for (const r of rows) if (r.agentType === NEW) { seen.add(key(r)); out.push(r); }
  for (const r of rows) if (r.agentType !== NEW && !seen.has(key(r))) { seen.add(key(r)); out.push(r); }
  return { ...doc, defaults: out };
}

/** `{ agents: ['cursor', …], profiles: { cursor: [ids], 'grok-build': [ids] } }` → one grok-build entry. */
function mergeHostSelection(sel: Record<string, unknown>, remap: (id: string) => string): Record<string, unknown> {
  const out = { ...sel };
  if (Array.isArray(out.agents)) out.agents = [...new Set((out.agents as unknown[]).map((a) => (a === OLD ? NEW : a)))];
  const profiles = out.profiles;
  if (profiles && typeof profiles === 'object' && !Array.isArray(profiles) && OLD in (profiles as object)) {
    const p = { ...(profiles as Record<string, unknown>) };
    const merged = [...(Array.isArray(p[NEW]) ? p[NEW] as unknown[] : []), ...(Array.isArray(p[OLD]) ? (p[OLD] as unknown[]).map((x) => (typeof x === 'string' && x.startsWith(`${OLD}:`) ? remap(x) : x)) : [])];
    delete p[OLD];
    p[NEW] = [...new Set(merged)];
    out.profiles = p;
  }
  return out;
}
