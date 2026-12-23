-- 011: ordered fallback catalogue profile ids for spawn_child schedule jobs.
-- NULL / blank = primary only (pre-feature behaviour). JSON array of strings otherwise.
ALTER TABLE schedule_jobs ADD COLUMN fallback_profile_ids TEXT;
