CREATE TABLE needs_you_dismissals (
  kind TEXT NOT NULL,
  ref_id TEXT NOT NULL,
  dismissed_at INTEGER NOT NULL,
  PRIMARY KEY (kind, ref_id)
);
