-- Migration 14: per-project custom sandbox configuration (nullable JSON).
-- Separate from projects.sandbox so switching Custom -> On/Off/Default preserves saved rules.
ALTER TABLE projects ADD COLUMN sandbox_custom TEXT;
