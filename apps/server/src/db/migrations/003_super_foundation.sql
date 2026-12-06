CREATE TABLE super_agents (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  enabled     INTEGER NOT NULL DEFAULT 0,
  project_id  TEXT NOT NULL UNIQUE REFERENCES projects(id),
  profile_id  TEXT,
  settings    TEXT NOT NULL DEFAULT '{}',
  created_at  INTEGER NOT NULL
);
CREATE TABLE super_grants (
  id          TEXT PRIMARY KEY,
  super_id    TEXT NOT NULL REFERENCES super_agents(id) ON DELETE CASCADE,
  target_kind TEXT NOT NULL CHECK (target_kind IN ('project')),
  target_id   TEXT NOT NULL,
  level       TEXT NOT NULL CHECK (level IN ('observe','request')),
  created_at  INTEGER NOT NULL,
  UNIQUE (super_id, target_kind, target_id)
);
ALTER TABLE remote_hosts ADD COLUMN super_access INTEGER NOT NULL DEFAULT 0;
