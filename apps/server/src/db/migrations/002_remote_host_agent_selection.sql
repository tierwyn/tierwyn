-- 002: per-host agent & model selection (Settings → Remote Hosts).
-- NULL = no selection: the host offers everything it allows, exactly as before this column.
-- Any other value is JSON text, read through parseHostSelection() in @tierwyn/shared.
ALTER TABLE remote_hosts ADD COLUMN agent_selection TEXT;
