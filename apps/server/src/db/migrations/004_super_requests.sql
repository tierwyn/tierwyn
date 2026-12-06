CREATE TABLE super_cards (
  id TEXT PRIMARY KEY, super_id TEXT NOT NULL REFERENCES super_agents(id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL, origin TEXT NOT NULL CHECK (origin IN ('operator_asked','super_proposed')),
  status TEXT NOT NULL CHECK (status IN ('proposed','approved','rejected','expired')),
  expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL, decided_at INTEGER
);
CREATE TABLE super_work_requests (
  id TEXT PRIMARY KEY, super_id TEXT NOT NULL REFERENCES super_agents(id) ON DELETE CASCADE,
  requesting_conversation_id TEXT NOT NULL, card_id TEXT NOT NULL REFERENCES super_cards(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL, mode TEXT NOT NULL CHECK (mode IN ('new','existing')),
  target_conversation_id TEXT, goal TEXT NOT NULL, intent_quote TEXT NOT NULL DEFAULT '',
  origin TEXT NOT NULL CHECK (origin IN ('operator_asked','super_proposed')),
  pointers TEXT NOT NULL DEFAULT '[]', template_name TEXT, profile_id TEXT NOT NULL, designation TEXT,
  delegation INTEGER NOT NULL DEFAULT 0, rationale TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL CHECK (status IN ('proposed','rejected','expired','open','stuck','settled')),
  operator_stepped_in INTEGER NOT NULL DEFAULT 0, result_summary TEXT,
  created_at INTEGER NOT NULL, decided_at INTEGER, dispatched_at INTEGER, settled_at INTEGER,
  stuck_notified_at INTEGER, notified_at INTEGER, acked_at INTEGER
);
CREATE INDEX idx_super_wr_status ON super_work_requests(super_id, status);
CREATE TABLE super_decisions (
  id TEXT PRIMARY KEY, super_id TEXT NOT NULL REFERENCES super_agents(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('proposed','approved','rejected','edited','expired','limit_hit','settled','stuck','dispatched')),
  ref_id TEXT, detail TEXT NOT NULL DEFAULT '{}', ts INTEGER NOT NULL
);
