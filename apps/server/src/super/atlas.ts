import type { Database } from 'better-sqlite3';
import {
  agentSupportsPermissionMode,
  isTaskStale,
  PENDING_TIMERS_LIST_CAP,
  type AgentProfile,
  type AtlasProject,
  type RemoteHostView,
  type SuperAtlas,
} from '@tierwyn/shared';
import type { WorkingTreeReadResult } from '../git/workingTree.js';
import { grantedProjects, requireGrant } from './access.js';
import { getDefaultSuper } from '../repositories/super.js';
import { listConversations, isStopped } from '../repositories/conversations.js';
import { listGlobalTaskDtos } from '../repositories/globalTasks.js';
import { getGlobalTasksSettings, listTemplates } from '../repositories/settings.js';
import { listAllPendingTimerSummaries } from '../repositories/conversationTimers.js';
import { listJobsForProject } from '../repositories/schedules.js';
import { MEMORY_VISIBLE_SQL } from '../repositories/memories.js';
import { readWorkingTree } from '../git/workingTree.js';
import { buildAgentUsageForAgent, type AgentUsageDeps } from '../routes/agentUsage.js';
import type { FileRoutesNodeHub } from '../routes/files.js';
import type { SessionManager } from '../sessionManager.js';
import { SuperError } from './errors.js';
import type { ProfileCatalogue } from '../catalogue.js';
import { usableSuperProfiles } from './resolveProfile.js';

export interface AtlasDeps {
  nodeHub: FileRoutesNodeHub;
  remoteHostView(id: string): RemoteHostView | undefined;
  sessionManager: Pick<SessionManager, 'inFlightSessionForConversation'>;
  usage: AgentUsageDeps;
  catalogue?: Pick<ProfileCatalogue, 'listAllProfiles'>;
}

const ATLAS_PROFILE_CAP = 200;

function gitFromTree(t: WorkingTreeReadResult): AtlasProject['git'] {
  if (!t.isRepo) return { branch: null, dirty: 0 };
  return {
    branch: t.branch || null,
    dirty: t.staged.length + t.unstaged.length,
    ahead: t.ahead,
    behind: t.behind,
  };
}

async function gitFor(
  db: Database,
  deps: AtlasDeps,
  projectRoot: string,
  hostId: string | null,
): Promise<AtlasProject['git']> {
  if (hostId) {
    const view = deps.remoteHostView(hostId);
    if (!view || view.state !== 'connected') return { error: 'host_disconnected' };
    try {
      const t = await deps.nodeHub.link(hostId).request<WorkingTreeReadResult>(
        'git.call',
        { method: 'readWorkingTree', cwd: projectRoot, args: [] },
      );
      return gitFromTree(t);
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'git_failed';
      return { error: msg.slice(0, 200) };
    }
  }
  try {
    return gitFromTree(readWorkingTree(projectRoot));
  } catch (e) {
    const msg = e instanceof Error ? e.message : 'git_failed';
    return { error: msg.slice(0, 200) };
  }
}

function memoryCount(db: Database, projectId: string): number {
  const row = db.prepare(
    `SELECT COUNT(*) AS n FROM memories WHERE project_id = ? AND ${MEMORY_VISIBLE_SQL}`,
  ).get(projectId) as { n: number };
  return row.n;
}

function spawnOutcomes(db: Database, projectId: string): AtlasProject['spawnOutcomes'] {
  return (db.prepare(
    `SELECT e.child_conversation_id AS childConversationId, e.outcome, e.status
       FROM spawn_edges e
       JOIN conversations c ON c.id = e.child_conversation_id
      WHERE c.project_id = ?
      ORDER BY e.created_at DESC
      LIMIT 20`,
  ).all(projectId) as Array<{ childConversationId: string; outcome: string | null; status: string }>).map((r) => ({
    childConversationId: r.childConversationId,
    outcome: r.outcome as AtlasProject['spawnOutcomes'][number]['outcome'],
    status: r.status,
  }));
}

export async function buildAtlas(
  db: Database,
  deps: AtlasDeps,
  superId: string,
  projectId?: string,
): Promise<SuperAtlas> {
  if (projectId) requireGrant(db, superId, projectId, 'observe');
  const granted = grantedProjects(db, superId, 'observe')
    .filter((g) => !projectId || g.project.id === projectId);
  const now = Date.now();
  const staleHours = getGlobalTasksSettings(db).staleAfterHours;
  const allTimers = listAllPendingTimerSummaries(db, PENDING_TIMERS_LIST_CAP).timers;
  const all = deps.catalogue?.listAllProfiles() ?? [];
  const hubUsable = usableSuperProfiles(all, undefined, deps.remoteHostView);
  const hubIds = new Set(hubUsable.map((p) => p.id));
  const union = new Map<string, AgentProfile>();
  if (granted.length === 0) {
    for (const p of hubUsable) union.set(p.id, p);
  } else {
    for (const g of granted) {
      for (const p of usableSuperProfiles(all, g.project, deps.remoteHostView)) union.set(p.id, p);
    }
  }

  const projects: AtlasProject[] = [];
  for (const g of granted) {
    const convs = listConversations(db, g.project.id).slice(0, 50);
    const conversations = convs.map((c) => {
      const live = deps.sessionManager.inFlightSessionForConversation(c.id);
      const status = live ? 'live' as const
        : c.archived ? 'archived' as const
        : isStopped(db, c.id) ? 'stopped' as const
        : 'idle' as const;
      return {
        id: c.id,
        title: c.title,
        status,
        lastActivityAt: c.updatedAt,
        description: c.description ?? null,
        designation: c.designation ?? null,
        parentId: c.parentConversationId ?? null,
      };
    });
    const tasks = listGlobalTaskDtos(db, {
      view: 'in_progress',
      projectId: g.project.id,
      isLive: (cid) => !!deps.sessionManager.inFlightSessionForConversation(cid),
    }).tasks;
    const hostView = g.hostId ? deps.remoteHostView(g.hostId) : undefined;
    const row: AtlasProject = {
      projectId: g.project.id,
      name: g.project.name,
      level: g.level,
      host: {
        id: g.hostId,
        name: hostView?.name ?? null,
        connected: g.hostId ? hostView?.state === 'connected' : true,
      },
      conversations,
      openTasks: tasks.map((t) => ({
        id: t.id,
        title: t.title,
        status: t.status,
        stale: isTaskStale(t, now, staleHours),
      })),
      pendingTimers: allTimers
        .filter((t) => t.projectId === g.project.id)
        .map((t) => ({ conversationId: t.conversationId, fireAt: t.fireAtMs })),
      schedules: listJobsForProject(db, g.project.id).map((j) => ({
        id: j.id,
        name: j.name,
        enabled: j.enabled,
        nextFireAt: j.nextFireAt ?? null,
      })),
      spawnOutcomes: spawnOutcomes(db, g.project.id),
      git: await gitFor(db, deps, g.project.rootPath, g.hostId),
      memoryCount: memoryCount(db, g.project.id),
    };
    if (g.hostId) {
      const ids = usableSuperProfiles(all, g.project, deps.remoteHostView).map((p) => p.id);
      if (ids.length !== hubIds.size || ids.some((id) => !hubIds.has(id))) row.profileIds = ids;
    }
    projects.push(row);
  }

  let quotas: SuperAtlas['quotas'] = [];
  try {
    quotas = await buildAgentUsageForAgent(deps.usage);
  } catch {
    quotas = [];
  }

  const profiles = [...union.values()]
    .sort((a, b) => a.label.localeCompare(b.label))
    .slice(0, ATLAS_PROFILE_CAP)
    .map((p) => ({
      id: p.id,
      label: p.label,
      agentType: p.agentType,
      permissionCapable: agentSupportsPermissionMode(p.agentType),
    }));
  const inRoster = new Set(profiles.map((p) => p.id));
  const roles: SuperAtlas['roles'] = [];
  for (const t of listTemplates(db)) {
    for (const r of t.roles) {
      if (inRoster.has(r.profileId)) {
        roles.push({ template: t.name, role: r.role, profileId: r.profileId });
      }
    }
  }

  return { generatedAt: now, projects, quotas, profiles, roles };
}

export function defaultSuperId(db: Database): string {
  const row = getDefaultSuper(db);
  if (!row) throw new SuperError('not_found');
  return row.id;
}
