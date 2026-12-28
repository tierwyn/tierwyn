-- Migration 15: newest agent event a voice call has read aloud in this conversation (epoch ms).
-- Kept in the DB so a new call, or one after a server restart, does not read the same reply again.
ALTER TABLE conversations ADD COLUMN voice_heard_ts INTEGER;
