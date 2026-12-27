ALTER TABLE super_cards ADD COLUMN auto_approved INTEGER NOT NULL DEFAULT 0;
ALTER TABLE super_cards ADD COLUMN hold_reason TEXT;
