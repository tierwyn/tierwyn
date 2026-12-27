ALTER TABLE super_cards ADD COLUMN ordered INTEGER NOT NULL DEFAULT 0;
ALTER TABLE super_cards ADD COLUMN shared_notes TEXT NOT NULL DEFAULT '';
ALTER TABLE super_cards ADD COLUMN revision INTEGER NOT NULL DEFAULT 1;
ALTER TABLE super_cards ADD COLUMN plan_state TEXT CHECK (plan_state IN ('running','paused','done','stopped'));
ALTER TABLE super_cards ADD COLUMN pause_reason TEXT;

-- Rebuild for the 'waiting' / 'cancelled' statuses. Nothing references this table.
CREATE TABLE super_work_requests_new (
  id TEXT PRIMARY KEY, super_id TEXT NOT NULL REFERENCES super_agents(id) ON DELETE CASCADE,
  requesting_conversation_id TEXT NOT NULL, card_id TEXT NOT NULL REFERENCES super_cards(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL, mode TEXT NOT NULL CHECK (mode IN ('new','existing')),
  target_conversation_id TEXT, goal TEXT NOT NULL, intent_quote TEXT NOT NULL DEFAULT '',
  origin TEXT NOT NULL CHECK (origin IN ('operator_asked','super_proposed')),
  pointers TEXT NOT NULL DEFAULT '[]', template_name TEXT, profile_id TEXT NOT NULL, designation TEXT,
  delegation INTEGER NOT NULL DEFAULT 0, rationale TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL CHECK (status IN ('proposed','rejected','expired','waiting','open','stuck','settled','cancelled')),
  operator_stepped_in INTEGER NOT NULL DEFAULT 0, result_summary TEXT,
  created_at INTEGER NOT NULL, decided_at INTEGER, dispatched_at INTEGER, settled_at INTEGER,
  stuck_notified_at INTEGER, notified_at INTEGER, acked_at INTEGER,
  step_index INTEGER NOT NULL DEFAULT 0,
  done_when TEXT NOT NULL DEFAULT '', notes TEXT NOT NULL DEFAULT '',
  pause_after INTEGER NOT NULL DEFAULT 0, released_at INTEGER, attempt INTEGER NOT NULL DEFAULT 1,
  outcome TEXT CHECK (outcome IN ('done','blocked','failed','unconfirmed')),
  outcome_by TEXT CHECK (outcome_by IN ('agent','server','operator')),
  reported_outcome TEXT, reported_summary TEXT, outcome_reported_at INTEGER, outcome_nudged_at INTEGER
);
INSERT INTO super_work_requests_new (
  id, super_id, requesting_conversation_id, card_id, project_id, mode, target_conversation_id, goal,
  intent_quote, origin, pointers, template_name, profile_id, designation, delegation, rationale, status,
  operator_stepped_in, result_summary, created_at, decided_at, dispatched_at, settled_at,
  stuck_notified_at, notified_at, acked_at, step_index)
SELECT
  id, super_id, requesting_conversation_id, card_id, project_id, mode, target_conversation_id, goal,
  intent_quote, origin, pointers, template_name, profile_id, designation, delegation, rationale, status,
  operator_stepped_in, result_summary, created_at, decided_at, dispatched_at, settled_at,
  stuck_notified_at, notified_at, acked_at,
  (SELECT COUNT(*) FROM super_work_requests p WHERE p.card_id = w.card_id AND p.rowid < w.rowid)
FROM super_work_requests w ORDER BY w.rowid;
DROP TABLE super_work_requests;
ALTER TABLE super_work_requests_new RENAME TO super_work_requests;
CREATE INDEX idx_super_wr_status ON super_work_requests(super_id, status);

CREATE TABLE super_decisions_new (
  id TEXT PRIMARY KEY, super_id TEXT NOT NULL REFERENCES super_agents(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('proposed','approved','rejected','edited','expired','limit_hit','settled','stuck','dispatched','paused','continued','retried','stopped','accepted')),
  ref_id TEXT, detail TEXT NOT NULL DEFAULT '{}', ts INTEGER NOT NULL
);
INSERT INTO super_decisions_new (id, super_id, kind, ref_id, detail, ts)
  SELECT id, super_id, kind, ref_id, detail, ts FROM super_decisions ORDER BY rowid;
DROP TABLE super_decisions;
ALTER TABLE super_decisions_new RENAME TO super_decisions;
