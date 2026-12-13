import { randomUUID } from 'crypto';
import { chmodSync, mkdirSync, rmSync } from 'fs';
import { join } from 'path';
import type { Database } from 'better-sqlite3';
import {
  DEFAULT_SUPER_NAME,
  SUPER_SETTINGS_DEFAULTS,
  sanitiseSuperSettings,
  type SuperAgentDto,
  type SuperGrantDto,
  type SuperLevel,
} from '@tierwyn/shared';
import { SuperError } from '../super/errors.js';
import { createConversation } from './conversations.js';
import { deleteProject, getProject } from './projects.js';
import { getSuperGlobalSettings, updateSuperGlobalSettings } from './settings.js';

interface SuperRow {
  id: string;
  name: string;
  enabled: number;
  project_id: string;
  conversation_id: string | null;
  profile_id: string | null;
  settings: string;
  created_at: number;
}

interface GrantRow {
  id: string;
  super_id: string;
  target_kind: 'project';
  target_id: string;
  level: SuperLevel;
  created_at: number;
}

export function superWorkspaceDir(dataDir: string, superId: string): string {
  return join(dataDir, 'super', superId);
}

/** Hub-owned dummy `$HOME`; sibling of `super/`, not bound RW as the workspace. */
export function superHomeDir(dataDir: string, superId: string): string {
  return join(dataDir, 'super-home', superId);
}

function toAgent(r: SuperRow): SuperAgentDto {
  return {
    id: r.id,
    name: r.name,
    enabled: r.enabled === 1,
    projectId: r.project_id,
    conversationId: r.conversation_id ?? null,
    profileId: r.profile_id,
    settings: sanitiseSuperSettings(JSON.parse(r.settings)),
    createdAt: r.created_at,
  };
}

function toGrant(r: GrantRow): SuperGrantDto {
  return {
    id: r.id,
    superId: r.super_id,
    targetKind: 'project',
    targetId: r.target_id,
    level: r.level,
    createdAt: r.created_at,
  };
}

export function listSupers(db: Database): SuperAgentDto[] {
  return (db.prepare('SELECT * FROM super_agents ORDER BY created_at ASC').all() as SuperRow[]).map(toAgent);
}

export function getSuper(db: Database, id: string): SuperAgentDto | undefined {
  const r = db.prepare('SELECT * FROM super_agents WHERE id = ?').get(id) as SuperRow | undefined;
  return r ? toAgent(r) : undefined;
}

export function getSuperByProjectId(db: Database, projectId: string): SuperAgentDto | undefined {
  const r = db.prepare('SELECT * FROM super_agents WHERE project_id = ?').get(projectId) as SuperRow | undefined;
  return r ? toAgent(r) : undefined;
}

export function getSuperByConversationId(db: Database, convId: string): SuperAgentDto | undefined {
  const r = db.prepare('SELECT * FROM super_agents WHERE conversation_id = ?').get(convId) as SuperRow | undefined;
  return r ? toAgent(r) : undefined;
}

function ensureWorkspace(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
}

function sanitiseName(raw: string): string {
  const name = raw.trim();
  if (name.length < 1 || name.length > 60) throw new SuperError('invalid_name');
  return name;
}

function assertUniqueName(db: Database, name: string, excludeId?: string): void {
  const hit = excludeId
    ? db.prepare('SELECT 1 FROM super_agents WHERE LOWER(name) = LOWER(?) AND id != ? LIMIT 1').get(name, excludeId)
    : db.prepare('SELECT 1 FROM super_agents WHERE LOWER(name) = LOWER(?) LIMIT 1').get(name);
  if (hit) throw new SuperError('duplicate_name');
}

export function createSuper(
  db: Database,
  dataDir: string,
  i: { name: string; profileId: string | null },
): SuperAgentDto {
  const name = sanitiseName(i.name);
  assertUniqueName(db, name);
  const id = randomUUID();
  const projectId = randomUUID();
  const now = Date.now();
  const root = superWorkspaceDir(dataDir, id);
  ensureWorkspace(root);
  try {
    db.transaction(() => {
      assertUniqueName(db, name);
      db.prepare(
        'INSERT INTO projects (id, name, root_path, created_at, system) VALUES (?, ?, ?, ?, 1)',
      ).run(projectId, name, root, now);
      db.prepare(
        `INSERT INTO super_agents (id, name, enabled, project_id, profile_id, settings, created_at)
         VALUES (?, ?, 0, ?, ?, ?, ?)`,
      ).run(id, name, projectId, i.profileId, JSON.stringify(SUPER_SETTINGS_DEFAULTS), now);
      const conv = createConversation(db, { projectId, title: name });
      db.prepare('UPDATE super_agents SET conversation_id = ? WHERE id = ?').run(conv.id, id);
    })();
  } catch (err) {
    try { rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
    throw err;
  }
  if (!getSuperGlobalSettings(db).defaultCreated) {
    updateSuperGlobalSettings(db, { defaultCreated: true });
  }
  return getSuper(db, id)!;
}

export function ensureDefaultSuper(db: Database, dataDir: string): SuperAgentDto | undefined {
  const existing = listSupers(db);
  if (existing.length > 0) {
    for (const s of existing) ensureWorkspace(superWorkspaceDir(dataDir, s.id));
    if (!getSuperGlobalSettings(db).defaultCreated) {
      updateSuperGlobalSettings(db, { defaultCreated: true });
    }
    return existing[0];
  }
  if (getSuperGlobalSettings(db).defaultCreated) return undefined;
  return createSuper(db, dataDir, { name: DEFAULT_SUPER_NAME, profileId: null });
}

/**
 * Boot-time inbox repair (migration 6 companion).
 * - Creates an inbox conversation for any Super whose conversation_id is NULL.
 * - Soft-archives any extra non-archived conversations in a Super's project (pre-migration side threads).
 */
export function ensureSuperInboxes(db: Database): { created: number; archived: number } {
  let created = 0;
  let archived = 0;
  for (const row of listSupers(db)) {
    let inboxId = row.conversationId;
    if (!inboxId) {
      const conv = createConversation(db, { projectId: row.projectId, title: row.name });
      db.prepare('UPDATE super_agents SET conversation_id = ? WHERE id = ?').run(conv.id, row.id);
      inboxId = conv.id;
      created++;
    }
    const info = db.prepare(
      'UPDATE conversations SET archived = 1 WHERE project_id = ? AND id != ? AND archived = 0',
    ).run(row.projectId, inboxId);
    archived += info.changes;
  }
  if (created > 0 || archived > 0) {
    console.log(`[super] inbox repair: created=${created} archived=${archived}`);
  }
  return { created, archived };
}

export function updateSuper(
  db: Database,
  id: string,
  patch: { name?: string; enabled?: boolean; profileId?: string | null; settings?: unknown },
): SuperAgentDto {
  const existing = getSuper(db, id);
  if (!existing) throw new SuperError('not_found');
  const name = patch.name !== undefined ? sanitiseName(patch.name) : existing.name;
  if (name.toLowerCase() !== existing.name.toLowerCase()) {
    assertUniqueName(db, name, id);
  }
  const enabled = patch.enabled ?? existing.enabled;
  const profileId = patch.profileId !== undefined ? patch.profileId : existing.profileId;
  const settings = patch.settings !== undefined ? sanitiseSuperSettings(patch.settings) : existing.settings;
  db.transaction(() => {
    db.prepare(
      'UPDATE super_agents SET name = ?, enabled = ?, profile_id = ?, settings = ? WHERE id = ?',
    ).run(name, enabled ? 1 : 0, profileId, JSON.stringify(settings), id);
    if (name !== existing.name) {
      db.prepare('UPDATE projects SET name = ? WHERE id = ?').run(name, existing.projectId);
      if (existing.conversationId) {
        db.prepare('UPDATE conversations SET title = ? WHERE id = ?').run(name, existing.conversationId);
      }
    }
  })();
  return getSuper(db, id)!;
}

export interface DeleteSuperRowsResult {
  ok: boolean;
  projectId: string | null;
  deletedConvIds: string[];
  ttsWavPaths: string[];
  nativeSessions: { agentId: string; nativeSessionId: string; projectId: string }[];
}

export function deleteSuperRows(db: Database, superId: string): DeleteSuperRowsResult {
  const row = getSuper(db, superId);
  if (!row) {
    return { ok: false, projectId: null, deletedConvIds: [], ttsWavPaths: [], nativeSessions: [] };
  }
  const deletedConvIds = (
    db.prepare('SELECT id FROM conversations WHERE project_id = ?').all(row.projectId) as { id: string }[]
  ).map((r) => r.id);

  let nativeSessions: { agentId: string; nativeSessionId: string; projectId: string }[] = [];
  if (deletedConvIds.length > 0) {
    const placeholders = deletedConvIds.map(() => '?').join(',');
    nativeSessions = (
      db.prepare(
        `SELECT DISTINCT agent_id AS agentId, native_session_id AS nativeSessionId
         FROM sessions
         WHERE conversation_id IN (${placeholders}) AND native_session_id IS NOT NULL`,
      ).all(...deletedConvIds) as { agentId: string; nativeSessionId: string }[]
    ).map((s) => ({ ...s, projectId: row.projectId }));
  }

  let ttsWavPaths: string[] = [];
  db.transaction(() => {
    db.prepare(
      `DELETE FROM needs_you_dismissals
       WHERE ref_id IN (
         SELECT id FROM super_cards WHERE super_id = ?
         UNION
         SELECT id FROM super_work_requests WHERE super_id = ?
       )`,
    ).run(superId, superId);
    db.prepare('DELETE FROM super_agents WHERE id = ?').run(superId);
    const res = deleteProject(db, row.projectId);
    ttsWavPaths = res.ttsWavPaths;
  })();

  return { ok: true, projectId: row.projectId, deletedConvIds, ttsWavPaths, nativeSessions };
}

export function listGrants(db: Database, superId: string): SuperGrantDto[] {
  return (db.prepare(
    'SELECT * FROM super_grants WHERE super_id = ? ORDER BY created_at ASC',
  ).all(superId) as GrantRow[]).map(toGrant);
}

export function upsertGrant(db: Database, superId: string, projectId: string, level: SuperLevel): SuperGrantDto {
  const project = getProject(db, projectId);
  if (!project) throw new SuperError('unknown_project');
  if (project.system || project.kind === 'isolated') throw new SuperError('system_project');
  const now = Date.now();
  const id = randomUUID();
  const row = db.prepare(
    `INSERT INTO super_grants (id, super_id, target_kind, target_id, level, created_at)
     VALUES (?, ?, 'project', ?, ?, ?)
     ON CONFLICT (super_id, target_kind, target_id) DO UPDATE SET level = excluded.level
     RETURNING *`,
  ).get(id, superId, projectId, level, now) as GrantRow;
  return toGrant(row);
}

export function deleteGrant(db: Database, superId: string, grantId: string): boolean {
  const info = db.prepare(
    'DELETE FROM super_grants WHERE super_id = ? AND (id = ? OR target_id = ?)',
  ).run(superId, grantId, grantId);
  return info.changes > 0;
}

export function revokeAllGrants(db: Database, superId: string): number {
  const info = db.prepare('DELETE FROM super_grants WHERE super_id = ?').run(superId);
  return info.changes;
}
