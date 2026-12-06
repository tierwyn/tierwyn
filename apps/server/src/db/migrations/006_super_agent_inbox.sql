ALTER TABLE super_agents ADD COLUMN conversation_id TEXT REFERENCES conversations(id) ON DELETE SET NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_super_agents_conversation ON super_agents(conversation_id);
UPDATE super_agents SET conversation_id = (
  SELECT c.id FROM conversations c WHERE c.project_id = super_agents.project_id
  ORDER BY c.updated_at DESC LIMIT 1
) WHERE conversation_id IS NULL;
