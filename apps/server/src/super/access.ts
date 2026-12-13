import { createHash } from 'crypto';
import type { Database } from 'better-sqlite3';
import type { Project, SuperExposureRow, SuperLevel } from '@tierwyn/shared';
import { getProject, listProjects } from '../repositories/projects.js';
import { getRemoteHost, listRemoteHosts } from '../repositories/remoteHosts.js';
import { listGrants } from '../repositories/super.js';
import { SuperError } from './errors.js';

export interface GrantedProject {
  project: Project;
  level: SuperLevel;
  hostId: string | null;
}

const LEVEL_RANK: Record<SuperLevel, number> = { observe: 1, request: 2 };

function meets(level: SuperLevel, min?: SuperLevel): boolean {
  if (!min) return true;
  return LEVEL_RANK[level] >= LEVEL_RANK[min];
}

function hostIdOf(project: Project): string | null {
  return project.remoteHostId ?? null;
}

function isBlockedByHost(db: Database, hostId: string | null): boolean {
  if (!hostId) return false;
  const host = getRemoteHost(db, hostId);
  return !host || !host.superAccess;
}

export function grantedProjects(db: Database, superId: string, minLevel?: SuperLevel): GrantedProject[] {
  const out: GrantedProject[] = [];
  for (const grant of listGrants(db, superId)) {
    if (grant.targetKind !== 'project') continue;
    if (!meets(grant.level, minLevel)) continue;
    const project = getProject(db, grant.targetId);
    if (!project || project.system || project.kind === 'isolated') continue;
    const hostId = hostIdOf(project);
    if (isBlockedByHost(db, hostId)) continue;
    out.push({ project, level: grant.level, hostId });
  }
  return out;
}

export function requireGrant(
  db: Database,
  superId: string,
  projectId: string,
  minLevel: SuperLevel,
): GrantedProject {
  const project = getProject(db, projectId);
  if (!project || project.system || project.kind === 'isolated') throw new SuperError('not_granted');
  const grant = listGrants(db, superId).find((g) => g.targetId === projectId);
  if (!grant) throw new SuperError('not_granted');
  const hostId = hostIdOf(project);
  if (isBlockedByHost(db, hostId)) throw new SuperError('blocked_by_host');
  if (!meets(grant.level, minLevel)) throw new SuperError('insufficient_level');
  return { project, level: grant.level, hostId };
}

export function exposureRows(
  db: Database,
  superId: string,
  hostName: (id: string) => string | null,
): SuperExposureRow[] {
  const grants = new Map(listGrants(db, superId).map((g) => [g.targetId, g.level]));
  const rows: SuperExposureRow[] = [];
  for (const project of listProjects(db)) {
    if (project.system || project.kind === 'isolated') continue;
    const hostId = hostIdOf(project);
    const blocked = isBlockedByHost(db, hostId) ? 'host_opt_in' as const : null;
    rows.push({
      projectId: project.id,
      projectName: project.name,
      hostId,
      hostName: hostId ? hostName(hostId) : null,
      level: grants.get(project.id) ?? null,
      hostOptIn: hostId ? !isBlockedByHost(db, hostId) : null,
      blocked,
    });
  }
  return rows;
}

export function grantFingerprint(db: Database, superId: string, masks: string[]): string {
  const grants = listGrants(db, superId)
    .map((g) => ({ t: g.targetId, l: g.level }))
    .sort((a, b) => a.t.localeCompare(b.t) || a.l.localeCompare(b.l));
  const hosts = listRemoteHosts(db)
    .map((h) => ({ id: h.id, a: h.superAccess ? 1 : 0 }))
    .sort((a, b) => a.id.localeCompare(b.id));
  const payload = JSON.stringify({ grants, hosts, masks: [...masks].sort() });
  return createHash('sha256').update(payload).digest('hex');
}
