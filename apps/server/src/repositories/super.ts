import { randomUUID } from 'crypto';
import { chmodSync, mkdirSync } from 'fs';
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
import { getProject } from './projects.js';

interface SuperRow {
  id: string;
  name: string;
  enabled: number;
  project_id: string;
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

/** Hub-owned dummy `$HOME/.claude`; sibling of `super/`, not bound RW as the workspace. */
export function superClaudeDir(dataDir: string, superId: string): string {
  return join(dataDir, 'super-claude', superId);
}

function toAgent(r: SuperRow): SuperAgentDto {
  return {
    id: r.id,
    name: r.name,
    enabled: r.enabled === 1,
    projectId: r.project_id,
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

export function getSuper(db: Database, id: string): SuperAgentDto | undefined {
  const r = db.prepare('SELECT * FROM super_agents WHERE id = ?').get(id) as SuperRow | undefined;
  return r ? toAgent(r) : undefined;
}

export function getDefaultSuper(db: Database): SuperAgentDto | undefined {
  const r = db.prepare('SELECT * FROM super_agents ORDER BY created_at ASC LIMIT 1').get() as SuperRow | undefined;
  return r ? toAgent(r) : undefined;
}

export function getSuperByProjectId(db: Database, projectId: string): SuperAgentDto | undefined {
  const r = db.prepare('SELECT * FROM super_agents WHERE project_id = ?').get(projectId) as SuperRow | undefined;
  return r ? toAgent(r) : undefined;
}

function ensureWorkspace(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
}

export function ensureDefaultSuper(db: Database, dataDir: string): SuperAgentDto {
  const existing = getDefaultSuper(db);
  if (existing) {
    ensureWorkspace(superWorkspaceDir(dataDir, existing.id));
    return existing;
  }
  const id = randomUUID();
  const projectId = randomUUID();
  const now = Date.now();
  const root = superWorkspaceDir(dataDir, id);
  ensureWorkspace(root);
  const tx = db.transaction(() => {
    db.prepare(
      'INSERT INTO projects (id, name, root_path, created_at, system) VALUES (?, ?, ?, ?, 1)',
    ).run(projectId, DEFAULT_SUPER_NAME, root, now);
    db.prepare(
      `INSERT INTO super_agents (id, name, enabled, project_id, profile_id, settings, created_at)
       VALUES (?, ?, 0, ?, NULL, ?, ?)`,
    ).run(id, DEFAULT_SUPER_NAME, projectId, JSON.stringify(SUPER_SETTINGS_DEFAULTS), now);
  });
  tx();
  return getSuper(db, id)!;
}

function sanitiseName(raw: string): string {
  const name = raw.trim();
  if (name.length < 1 || name.length > 60) throw new SuperError('invalid_name');
  return name;
}

export function updateSuper(
  db: Database,
  id: string,
  patch: { name?: string; enabled?: boolean; profileId?: string | null; settings?: unknown },
): SuperAgentDto {
  const existing = getSuper(db, id);
  if (!existing) throw new SuperError('not_found');
  const name = patch.name !== undefined ? sanitiseName(patch.name) : existing.name;
  const enabled = patch.enabled ?? existing.enabled;
  const profileId = patch.profileId !== undefined ? patch.profileId : existing.profileId;
  const settings = patch.settings !== undefined ? sanitiseSuperSettings(patch.settings) : existing.settings;
  db.transaction(() => {
    db.prepare(
      'UPDATE super_agents SET name = ?, enabled = ?, profile_id = ?, settings = ? WHERE id = ?',
    ).run(name, enabled ? 1 : 0, profileId, JSON.stringify(settings), id);
    if (name !== existing.name) {
      db.prepare('UPDATE projects SET name = ? WHERE id = ?').run(name, existing.projectId);
    }
  })();
  return getSuper(db, id)!;
}

export function listGrants(db: Database, superId: string): SuperGrantDto[] {
  return (db.prepare(
    'SELECT * FROM super_grants WHERE super_id = ? ORDER BY created_at ASC',
  ).all(superId) as GrantRow[]).map(toGrant);
}

export function upsertGrant(db: Database, superId: string, projectId: string, level: SuperLevel): SuperGrantDto {
  const project = getProject(db, projectId);
  if (!project) throw new SuperError('unknown_project');
  if (project.system) throw new SuperError('system_project');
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
