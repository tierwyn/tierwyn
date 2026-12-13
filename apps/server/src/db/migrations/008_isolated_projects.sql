ALTER TABLE projects ADD COLUMN kind TEXT NOT NULL DEFAULT 'normal'
  CHECK (kind IN ('normal','isolated'));
ALTER TABLE projects ADD COLUMN isolation TEXT;  -- JSON, NULL unless kind='isolated'
ALTER TABLE projects ADD COLUMN assistant_conversation_id TEXT REFERENCES conversations(id) ON DELETE SET NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_projects_assistant_conversation ON projects(assistant_conversation_id);

CREATE TABLE IF NOT EXISTS isolated_grants (     -- opt-in project access
  id                TEXT PRIMARY KEY,
  project_id        TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,  -- the isolated project
  target_project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,  -- the project it may read
  created_at        INTEGER NOT NULL,
  UNIQUE (project_id, target_project_id)
);
