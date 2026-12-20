import type { Database } from 'better-sqlite3';

/**
 * Migration 010: rename the `cursor-usage` plugin id to `grok-build-usage`.
 * Moves vault secrets (ciphertext has no plugin_id AAD), invocation history,
 * per-plugin settings overrides, and any disabled-list entry. Idempotent.
 */
export function renameCursorUsagePlugin(db: Database): void {
  const OLD_ID = 'cursor-usage';
  const NEW_ID = 'grok-build-usage';

  // 1. Move stored vault secrets (keep target row if one already exists).
  db.prepare(
    `UPDATE OR IGNORE plugin_secrets SET plugin_id = ? WHERE plugin_id = ?`,
  ).run(NEW_ID, OLD_ID);

  // 2. Keep call history under one id.
  db.prepare(
    `UPDATE plugin_invocations SET plugin_id = ? WHERE plugin_id = ?`,
  ).run(NEW_ID, OLD_ID);

  // 3. Move per-plugin settings override if present and target is absent.
  const oldKey = `plugin:${OLD_ID}`;
  const newKey = `plugin:${NEW_ID}`;
  const oldRow = db.prepare('SELECT value FROM settings WHERE key = ?').get(oldKey) as { value: string } | undefined;
  const newRow = db.prepare('SELECT value FROM settings WHERE key = ?').get(newKey) as { value: string } | undefined;
  if (oldRow && !newRow) {
    let value = oldRow.value;
    try {
      const parsed = JSON.parse(value) as Record<string, unknown>;
      if (typeof parsed.matchAgent === 'string' && parsed.matchAgent.includes('cursor') && !parsed.matchAgent.includes('grok-build')) {
        parsed.matchAgent = '^(grok-build|grok-bot)$';
        value = JSON.stringify(parsed);
      }
    } catch { /* leave raw value alone */ }
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run(newKey, value);
    db.prepare('DELETE FROM settings WHERE key = ?').run(oldKey);
  }

  // 4. Replace `cursor-usage` with `grok-build-usage` in `plugins.disabled`.
  const pluginsRow = db.prepare("SELECT value FROM settings WHERE key = 'plugins'").get() as { value: string } | undefined;
  if (pluginsRow) {
    try {
      const parsed = JSON.parse(pluginsRow.value) as { disabled?: unknown };
      if (Array.isArray(parsed.disabled) && parsed.disabled.includes(OLD_ID)) {
        const next = Array.from(new Set(
          parsed.disabled.map((id) => (id === OLD_ID ? NEW_ID : id)),
        ));
        db.prepare("UPDATE settings SET value = ? WHERE key = 'plugins'").run(
          JSON.stringify({ ...parsed, disabled: next }),
        );
      }
    } catch { /* leave malformed settings alone */ }
  }
}
