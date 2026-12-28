import { randomUUID } from 'crypto';
import { join } from 'path';
import type { Database } from 'better-sqlite3';
import {
  FALLBACK_CAPABILITY_PROFILE_ID,
  ISOLATION_DEFAULTS,
  type AssistantGrantDto,
  type IsolationSettings,
  type Project,
  type RuleError,
} from '@tierwyn/shared';
import { hubOwnAddresses, validateRulesAgainstHost } from '../sandbox/netPolicy.js';
import { ensureSpace, removeSpaceAndHome } from '../isolated/space.js';
import { getCapabilityProfile } from './capabilityProfiles.js';
import { createConversation } from './conversations.js';
import { getProject, isolationFromCell, sanitiseIsolationKeepingMasks } from './projects.js';

export class AssistantError extends Error {
  name = 'AssistantError';
  constructor(
    public code: string,
    message?: string,
    public extra?: Record<string, unknown>,
  ) {
    super(message ?? code);
  }
}

export function isolatedSpaceDir(dataDir: string, projectId: string): string {
  return join(dataDir, 'isolated', projectId);
}

export function isolatedHomeDir(dataDir: string, projectId: string, agentType: string): string {
  return join(dataDir, 'isolated-home', projectId, agentType);
}

/** Per-thread dummy home for non-inbox conversations (forks, spawn children) in an isolated project. */
export function isolatedThreadHomeDir(
  dataDir: string,
  projectId: string,
  conversationId: string,
  agentType: string,
): string {
  return join(dataDir, 'isolated-home', projectId, 'threads', conversationId, agentType);
}

export function parseIsolationWrite(raw: unknown, storedMasks: readonly string[] = []): IsolationSettings {
  // Mask limits apply to new masks only, so an Assistant already over them can still be edited.
  const stored = new Set(storedMasks);
  const sanitised = sanitiseIsolationKeepingMasks(raw, (masks) => masks.every((m) => stored.has(m)));
  if (!sanitised.ok) {
    throw new AssistantError(sanitised.error, sanitised.error, sanitised.index !== undefined ? { index: sanitised.index } : undefined);
  }
  const host = validateRulesAgainstHost(sanitised.value.network.localRules, hubOwnAddresses());
  if (!host.ok) {
    throw new AssistantError(host.error, host.error, { index: host.index });
  }
  return sanitised.value;
}

export function sanitiseName(raw: string): string {
  const name = raw.trim();
  if (name.length < 1 || name.length > 60) throw new AssistantError('invalid_name');
  return name;
}

export function isolationToJson(s: IsolationSettings): string {
  return JSON.stringify(s);
}

export function createIsolatedProject(
  db: Database,
  dataDir: string,
  input: { name: string; isolation?: unknown },
): Project {
  const name = sanitiseName(input.name);
  const isolation = parseIsolationWrite(input.isolation);
  const id = randomUUID();
  const now = Date.now();
  const root = ensureSpace(dataDir, id);
  try {
    db.transaction(() => {
      db.prepare(
        "INSERT INTO projects (id, name, root_path, created_at, kind, isolation) VALUES (?,?,?,?,'isolated',?)",
      ).run(id, name, root, now, isolationToJson(isolation));
      const def = isolation.defaultProfileId?.trim();
      const capProfile = (def && getCapabilityProfile(db, def)) ? def : FALLBACK_CAPABILITY_PROFILE_ID;
      const conv = createConversation(db, {
        projectId: id,
        title: name,
        ...(isolation.templateName ? { templateName: isolation.templateName } : {}),
        capabilityProfile: capProfile,
      });
      db.prepare('UPDATE projects SET assistant_conversation_id = ? WHERE id = ?').run(conv.id, id);
    })();
  } catch (err) {
    try { removeSpaceAndHome(dataDir, id); } catch { /* best-effort */ }
    throw err;
  }
  return getProject(db, id)!;
}

export function getIsolatedByConversationId(db: Database, convId: string): Project | undefined {
  const row = db.prepare(
    "SELECT id FROM projects WHERE kind = 'isolated' AND assistant_conversation_id = ?",
  ).get(convId) as { id: string } | undefined;
  return row ? getProject(db, row.id) : undefined;
}

export function updateIsolation(db: Database, id: string, isolation: IsolationSettings): Project | undefined {
  const existing = getProject(db, id);
  if (!existing || existing.kind !== 'isolated') return undefined;
  const merged: IsolationSettings = {
    ...isolation,
    ...(existing.isolation?.archived ? { archived: true } : {}),
  };
  if (existing.isolation?.archived && isolation.archived === false) delete merged.archived;
  if (isolation.archived === true) merged.archived = true;
  db.prepare('UPDATE projects SET isolation = ? WHERE id = ? AND kind = ?').run(isolationToJson(merged), id, 'isolated');
  return getProject(db, id);
}

export function setIsolatedArchived(db: Database, id: string, archived: boolean): Project | undefined {
  const existing = getProject(db, id);
  if (!existing || existing.kind !== 'isolated') return undefined;
  const next: IsolationSettings = { ...(existing.isolation ?? { ...ISOLATION_DEFAULTS }) };
  if (archived) next.archived = true;
  else delete next.archived;
  db.prepare('UPDATE projects SET isolation = ? WHERE id = ? AND kind = ?').run(isolationToJson(next), id, 'isolated');
  return getProject(db, id);
}

export function updateIsolatedName(db: Database, id: string, name: string): Project | undefined {
  const existing = getProject(db, id);
  if (!existing || existing.kind !== 'isolated') return undefined;
  const clean = sanitiseName(name);
  db.prepare('UPDATE projects SET name = ? WHERE id = ?').run(clean, id);
  if (existing.assistantConversationId) {
    db.prepare('UPDATE conversations SET title = ? WHERE id = ?').run(clean, existing.assistantConversationId);
  }
  return getProject(db, id);
}

interface GrantRow {
  id: string;
  project_id: string;
  target_project_id: string;
  created_at: number;
  target_name?: string;
}

export function listGrants(db: Database, projectId: string): AssistantGrantDto[] {
  const rows = db.prepare(
    `SELECT g.id, g.project_id, g.target_project_id, g.created_at, p.name AS target_name
     FROM isolated_grants g
     JOIN projects p ON p.id = g.target_project_id
     WHERE g.project_id = ?
     ORDER BY g.created_at ASC`,
  ).all(projectId) as GrantRow[];
  return rows.map((r) => ({
    id: r.id,
    targetProjectId: r.target_project_id,
    targetName: r.target_name ?? r.target_project_id,
    createdAt: r.created_at,
  }));
}

function assertGrantTarget(db: Database, projectId: string, targetId: string): Project {
  if (targetId === projectId) throw new AssistantError('bad_grant_target');
  const target = getProject(db, targetId);
  if (!target) throw new AssistantError('bad_grant_target');
  if (target.system) throw new AssistantError('bad_grant_target');
  if (target.kind === 'isolated') throw new AssistantError('bad_grant_target');
  if (target.remoteHostId) throw new AssistantError('bad_grant_target');
  return target;
}

export function setGrants(db: Database, projectId: string, targetIds: string[]): AssistantGrantDto[] {
  const owner = getProject(db, projectId);
  if (!owner || owner.kind !== 'isolated') throw new AssistantError('not_found');
  const unique = [...new Set(targetIds)];
  for (const tid of unique) assertGrantTarget(db, projectId, tid);
  const now = Date.now();
  db.transaction(() => {
    db.prepare('DELETE FROM isolated_grants WHERE project_id = ?').run(projectId);
    const ins = db.prepare(
      'INSERT INTO isolated_grants (id, project_id, target_project_id, created_at) VALUES (?,?,?,?)',
    );
    for (const tid of unique) ins.run(randomUUID(), projectId, tid, now);
  })();
  return listGrants(db, projectId);
}

export function deleteGrant(db: Database, projectId: string, grantId: string): boolean {
  const info = db.prepare(
    'DELETE FROM isolated_grants WHERE project_id = ? AND (id = ? OR target_project_id = ?)',
  ).run(projectId, grantId, grantId);
  return info.changes > 0;
}

export function wipeAssistantMemories(db: Database, projectId: string): number {
  const info = db.prepare('DELETE FROM memories WHERE project_id = ?').run(projectId);
  return info.changes;
}

export function requireIsolated(db: Database, id: string): Project {
  const p = getProject(db, id);
  if (!p || p.kind !== 'isolated') throw new AssistantError('not_found');
  return p;
}

/** Re-export so callers that only have a cell can round-trip archived. */
export { isolationFromCell };

export type { RuleError };
