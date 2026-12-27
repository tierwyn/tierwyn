import { promises as dns } from 'dns';
import type { Express, Response } from 'express';
import type { Database } from 'better-sqlite3';
import {
  ASSISTANT_TRIFECTA_CONFIRM,
  hasWebReach,
  FALLBACK_CAPABILITY_PROFILE_ID,
  ISOLATED_ADAPTERS,
  ISOLATED_UNSUPPORTED,
  ISOLATION_DEFAULTS,
  type AssistantDto,
  type IsolationSettings,
  type PrivateAssistantsGlobal,
  type ServerFrame,
} from '@tierwyn/shared';
import { AGENT_BINARIES, binaryOnPath, discoverInstalledAgents } from '../discovery.js';
import * as isolatedLaunch from '../sandbox/isolatedLaunch.js';
import { decide, refuseBeforeLookup, hubOwnAddresses, localSuggestions } from '../sandbox/netPolicy.js';
import { getCapabilityProfile } from '../repositories/capabilityProfiles.js';
import {
  countConversations,
  deleteProject,
  listIsolatedProjects,
} from '../repositories/projects.js';
import {
  AssistantError,
  createIsolatedProject,
  deleteGrant,
  listGrants,
  parseIsolationWrite,
  requireIsolated,
  sanitiseName,
  setGrants,
  setIsolatedArchived,
  updateIsolatedName,
  updateIsolation,
  wipeAssistantMemories,
} from '../repositories/isolated.js';
import { listConversations, setConversationCapabilityProfile, setConversationTemplate } from '../repositories/conversations.js';
import { archiveConversation } from '../repositories/retention.js';
import {
  getPrivateAssistantsGlobal,
  updatePrivateAssistantsGlobal,
} from '../repositories/settings.js';
import { ensureSpace, removeSpaceAndHome, spaceUsage, wipeSpaceContents } from '../isolated/space.js';
import { refreshConversationCapabilityTokens, type CapabilityRefreshSessions } from '../spawn/capabilityRefresh.js';
import { revokeSpawnTokensForConversation } from '../spawn/tokens.js';
import { unlinkTtsWavPaths } from '../repositories/ttsRecordings.js';

export interface AssistantRouteDeps {
  getDb: () => Database;
  dataDir: string;
  sessionManager: CapabilityRefreshSessions & {
    inFlightSessionForConversation(conversationId: string): { id: string } | undefined;
    stopSession(sessionId: string, opts?: { initiatedBy?: string }): Promise<unknown>;
    runningHelperCount?(conversationId: string): number;
    activeSessions?(): Array<{ conversationId: string }>;
  };
  broadcastAll: (f: ServerFrame) => void;
  isolatedSandboxReady?: () => { ok: boolean; reason?: string };
  lookup?: (host: string) => Promise<string>;
  archiveConversation?: typeof archiveConversation;
}

function sandboxReady(deps: AssistantRouteDeps): { ok: boolean; reason?: string } {
  return (deps.isolatedSandboxReady ?? isolatedLaunch.isolatedSandboxReady)();
}

async function defaultLookup(host: string): Promise<string> {
  const r = await dns.lookup(host);
  return r.address;
}

function statusFor(code: string): number {
  switch (code) {
    case 'not_found':
      return 404;
    case 'isolated_sandbox_unavailable':
    case 'helpers_running':
    case 'archive_failed':
      return 409;
    default:
      return 400;
  }
}

function sendErr(res: Response, e: unknown): boolean {
  if (!(e instanceof AssistantError)) return false;
  res.status(statusFor(e.code)).json({ error: e.code, code: e.code, ...(e.extra ?? {}) });
  return true;
}

function isTrifecta(publicOn: boolean, grantCount: number): boolean {
  return publicOn && grantCount > 0;
}

function hasConfirm(body: { confirm?: unknown }): boolean {
  return typeof body.confirm === 'string' && body.confirm === ASSISTANT_TRIFECTA_CONFIRM;
}

function requireTrifectaTransition(
  prevPublic: boolean,
  prevGrants: number,
  nextPublic: boolean,
  nextGrants: number,
  body: { confirm?: unknown },
): void {
  if (isTrifecta(nextPublic, nextGrants) && !isTrifecta(prevPublic, prevGrants) && !hasConfirm(body)) {
    throw new AssistantError('confirm_required');
  }
}

function liveOnProject(
  db: Database,
  deps: AssistantRouteDeps,
  projectId: string,
): boolean {
  const ids = new Set(listConversations(db, projectId, { includeArchived: true }).map((c) => c.id));
  if (deps.sessionManager.activeSessions) {
    return deps.sessionManager.activeSessions().some((s) => ids.has(s.conversationId));
  }
  for (const id of ids) {
    if (deps.sessionManager.inFlightSessionForConversation(id)) return true;
  }
  return false;
}

function assistantStatus(
  archived: boolean,
  enabled: boolean,
  global: PrivateAssistantsGlobal,
  ready: { ok: boolean },
  running: boolean,
): AssistantDto['status'] {
  if (archived) return 'archived';
  if (global.killSwitch) return 'killed_global';
  if (!enabled) return 'disabled';
  if (!ready.ok) return 'sandbox_unavailable';
  if (running) return 'running';
  return 'ready';
}

function toDto(
  db: Database,
  deps: AssistantRouteDeps,
  p: { id: string; name: string; rootPath: string; assistantConversationId?: string | null; isolation?: IsolationSettings },
  global: PrivateAssistantsGlobal,
  ready: { ok: boolean; reason?: string },
): AssistantDto {
  const isolation = p.isolation ?? { ...ISOLATION_DEFAULTS, network: { ...ISOLATION_DEFAULTS.network, localRules: [] }, masks: [] };
  const archived = isolation.archived === true;
  const enabled = isolation.enabled !== false;
  return {
    id: p.id,
    name: p.name,
    rootPath: p.rootPath,
    conversationId: p.assistantConversationId ?? null,
    enabled,
    archived,
    isolation,
    grants: listGrants(db, p.id),
    conversationCount: countConversations(db, p.id),
    status: assistantStatus(archived, enabled, global, ready, liveOnProject(db, deps, p.id)),
  };
}

async function reapIsolatedProject(db: Database, deps: AssistantRouteDeps, projectId: string): Promise<void> {
  const convs = listConversations(db, projectId, { includeArchived: true });
  for (const conv of convs) {
    const live = deps.sessionManager.inFlightSessionForConversation(conv.id);
    if (live) await deps.sessionManager.stopSession(live.id, { initiatedBy: 'system' });
    await deps.sessionManager.reapParkedSessions(conv.id, { all: true });
    revokeSpawnTokensForConversation(conv.id);
  }
}

/**
 * Only reap live/parked turns when disabling the assistant or when security /
 * sandbox / capability / delegation settings actually changed. Timing-only edits
 * (`idleResetMinutes`, `compactAtTokens`) and re-enabling (`enabled: true`) are
 * read fresh at next turn start and must not kill a running turn.
 */
function needsReapAfterIsolationPatch(
  prev: IsolationSettings | undefined,
  next: IsolationSettings,
): boolean {
  if (next.enabled === false) return true;
  const prevNet = prev?.network ?? ISOLATION_DEFAULTS.network;
  if (JSON.stringify(prevNet) !== JSON.stringify(next.network)) return true;
  if (JSON.stringify(prev?.masks ?? []) !== JSON.stringify(next.masks)) return true;
  if ((prev?.defaultProfileId ?? null) !== (next.defaultProfileId ?? null)) return true;
  if ((prev?.templateName ?? null) !== (next.templateName ?? null)) return true;
  return false;
}

function helpersOnProject(db: Database, deps: AssistantRouteDeps, projectId: string): number {
  const count = deps.sessionManager.runningHelperCount;
  if (!count) return 0;
  return listConversations(db, projectId, { includeArchived: true })
    .reduce((n, c) => n + count(c.id), 0);
}

function mergeIsolationInput(body: Record<string, unknown>): unknown {
  const isolation = (body.isolation && typeof body.isolation === 'object' && !Array.isArray(body.isolation))
    ? { ...(body.isolation as Record<string, unknown>) }
    : {};
  if (Object.prototype.hasOwnProperty.call(body, 'defaultProfileId')) {
    isolation.defaultProfileId = body.defaultProfileId;
  }
  if (Object.prototype.hasOwnProperty.call(body, 'templateName')) {
    isolation.templateName = body.templateName;
  }
  if (Object.prototype.hasOwnProperty.call(body, 'enabled')) {
    isolation.enabled = body.enabled;
  }
  if (Object.prototype.hasOwnProperty.call(body, 'idleResetMinutes')) {
    isolation.idleResetMinutes = body.idleResetMinutes;
  }
  if (Object.prototype.hasOwnProperty.call(body, 'compactAtTokens')) {
    isolation.compactAtTokens = body.compactAtTokens;
  }
  return isolation;
}

function assertProfile(db: Database, id: string | null | undefined): void {
  if (id == null || id === '' || id === FALLBACK_CAPABILITY_PROFILE_ID) return;
  if (!getCapabilityProfile(db, id)) throw new AssistantError('unknown_profile');
}

async function rewriteCapabilityProfiles(
  db: Database,
  deps: AssistantRouteDeps,
  projectId: string,
  profileId: string | null | undefined,
): Promise<void> {
  const next = profileId && profileId.trim() ? profileId.trim() : FALLBACK_CAPABILITY_PROFILE_ID;
  assertProfile(db, next);
  const convs = listConversations(db, projectId, { includeArchived: true });
  for (const conv of convs) {
    setConversationCapabilityProfile(db, conv.id, next);
    await refreshConversationCapabilityTokens(conv.id, deps.sessionManager);
  }
}

export function registerAssistantsRoutes(app: Express, deps: AssistantRouteDeps): void {
  app.get('/assistants', (_req, res) => {
    try {
      const db = deps.getDb();
      const global = getPrivateAssistantsGlobal(db);
      const ready = sandboxReady(deps);
      const assistants = listIsolatedProjects(db).map((p) => toDto(db, deps, p, global, ready));
      res.json({ assistants, sandboxReady: ready, global });
    } catch (e) {
      if (!sendErr(res, e)) throw e;
    }
  });

  app.get('/assistants/network/suggestions', (_req, res) => {
    try {
      res.json({ suggestions: localSuggestions() });
    } catch (e) {
      if (!sendErr(res, e)) throw e;
    }
  });

  app.get('/assistants/adapters', (_req, res) => {
    try {
      const db = deps.getDb();
      const ready = sandboxReady(deps);
      const installed = new Map(discoverInstalledAgents(db).map((a) => [a.agentType, a]));
      const supported = Object.entries(ISOLATED_ADAPTERS).map(([agentType, spec]) => {
        const info = installed.get(agentType);
        const binReady = info?.installed ?? binaryOnPath(AGENT_BINARIES[agentType]?.bin ?? agentType);
        const ok = binReady && ready.ok;
        return {
          agentType,
          label: spec.label,
          ready: ok,
          ...(ok ? {} : { reason: !binReady ? (info?.installHint ?? 'not installed') : ready.reason }),
        };
      });
      const unsupported = Object.entries(ISOLATED_UNSUPPORTED).map(([agentType, reason]) => ({ agentType, reason }));
      res.json({ supported, unsupported });
    } catch (e) {
      if (!sendErr(res, e)) throw e;
    }
  });

  app.get('/settings/assistants', (_req, res) => {
    try {
      res.json({ global: getPrivateAssistantsGlobal(deps.getDb()), sandboxReady: sandboxReady(deps) });
    } catch (e) {
      if (!sendErr(res, e)) throw e;
    }
  });

  app.post('/settings/assistants', async (req, res) => {
    try {
      const db = deps.getDb();
      const body = (req.body ?? {}) as Record<string, unknown>;
      const patch: Partial<PrivateAssistantsGlobal> = {};
      if (typeof body.killSwitch === 'boolean') patch.killSwitch = body.killSwitch;
      if (typeof body.allowBypassOnly === 'boolean') patch.allowBypassOnly = body.allowBypassOnly;
      const prev = getPrivateAssistantsGlobal(db);
      const next = updatePrivateAssistantsGlobal(db, patch);
      if (!prev.killSwitch && next.killSwitch) {
        for (const p of listIsolatedProjects(db)) {
          await reapIsolatedProject(db, deps, p.id);
        }
      }
      res.json({ global: next, sandboxReady: sandboxReady(deps) });
    } catch (e) {
      if (!sendErr(res, e)) throw e;
    }
  });

  app.post('/assistants', (req, res) => {
    try {
      const ready = sandboxReady(deps);
      if (!ready.ok) {
        throw new AssistantError('isolated_sandbox_unavailable', ready.reason);
      }
      const body = (req.body ?? {}) as Record<string, unknown>;
      if (typeof body.name !== 'string') throw new AssistantError('invalid_name');
      const merged = mergeIsolationInput(body) as Record<string, unknown>;
      if (merged.defaultProfileId == null) merged.defaultProfileId = FALLBACK_CAPABILITY_PROFILE_ID;
      assertProfile(deps.getDb(), typeof merged.defaultProfileId === 'string' ? merged.defaultProfileId : null);
      const created = createIsolatedProject(deps.getDb(), deps.dataDir, {
        name: body.name,
        isolation: merged,
      });
      deps.broadcastAll({ type: 'conversations_changed', projectIds: [created.id] });
      const global = getPrivateAssistantsGlobal(deps.getDb());
      res.status(201).json(toDto(deps.getDb(), deps, created, global, ready));
    } catch (e) {
      if (!sendErr(res, e)) throw e;
    }
  });

  app.patch('/assistants/:id', async (req, res) => {
    try {
      const db = deps.getDb();
      const existing = requireIsolated(db, req.params.id);
      const body = (req.body ?? {}) as Record<string, unknown>;
      const nextName = typeof body.name === 'string' ? sanitiseName(body.name) : undefined;

      const isolationTouched = Object.prototype.hasOwnProperty.call(body, 'isolation')
        || Object.prototype.hasOwnProperty.call(body, 'defaultProfileId')
        || Object.prototype.hasOwnProperty.call(body, 'templateName')
        || Object.prototype.hasOwnProperty.call(body, 'enabled')
        || Object.prototype.hasOwnProperty.call(body, 'idleResetMinutes')
        || Object.prototype.hasOwnProperty.call(body, 'compactAtTokens');
      let nextIso: IsolationSettings | undefined;
      if (isolationTouched) {
        const bodyIso = (body.isolation && typeof body.isolation === 'object' && !Array.isArray(body.isolation))
          ? body.isolation as Record<string, unknown>
          : {};
        const merged: Record<string, unknown> = {
          ...(existing.isolation ?? {}),
          ...bodyIso,
          network: {
            ...(existing.isolation?.network ?? { public: false, private: false, localRules: [] }),
            ...((bodyIso.network && typeof bodyIso.network === 'object' && !Array.isArray(bodyIso.network))
              ? bodyIso.network as Record<string, unknown>
              : {}),
          },
        };
        if (Object.prototype.hasOwnProperty.call(body, 'defaultProfileId')) {
          merged.defaultProfileId = body.defaultProfileId;
        }
        if (Object.prototype.hasOwnProperty.call(body, 'templateName')) {
          merged.templateName = body.templateName;
        }
        if (Object.prototype.hasOwnProperty.call(body, 'enabled')) {
          merged.enabled = body.enabled;
        }
        if (Object.prototype.hasOwnProperty.call(body, 'idleResetMinutes')) {
          merged.idleResetMinutes = body.idleResetMinutes;
        }
        if (Object.prototype.hasOwnProperty.call(body, 'compactAtTokens')) {
          merged.compactAtTokens = body.compactAtTokens;
        }
        nextIso = parseIsolationWrite(merged);
        if (typeof body.defaultProfileId === 'string' || body.defaultProfileId === null) {
          nextIso.defaultProfileId = body.defaultProfileId;
        }
        if (typeof body.templateName === 'string' || body.templateName === null) {
          nextIso.templateName = body.templateName;
        }
        assertProfile(db, nextIso.defaultProfileId);
        const grants = listGrants(db, existing.id).length;
        requireTrifectaTransition(
          existing.isolation?.network.public === true,
          grants,
          nextIso.network.public,
          grants,
          body,
        );
        const prevHosts = existing.isolation?.network.allowHosts ?? [];
        if (grants > 0 && nextIso.network.allowHosts?.some((h) => !prevHosts.includes(h)) && !hasConfirm(body)) {
          throw new AssistantError('confirm_required');
        }
      }

      const prevProfile = existing.isolation?.defaultProfileId ?? null;
      db.transaction(() => {
        if (nextName !== undefined) updateIsolatedName(db, existing.id, nextName);
        if (nextIso) updateIsolation(db, existing.id, nextIso);
        // Sessions read the template from the inbox conversation, not from isolation.
        const template = nextIso?.templateName ?? null;
        if (nextIso && existing.assistantConversationId && template !== (existing.isolation?.templateName ?? null)) {
          setConversationTemplate(db, existing.assistantConversationId, template);
        }
      })();

      if (nextIso && (nextIso.defaultProfileId ?? null) !== prevProfile) {
        await rewriteCapabilityProfiles(db, deps, existing.id, nextIso.defaultProfileId);
      }
      if (nextIso && needsReapAfterIsolationPatch(existing.isolation, nextIso)) {
        await reapIsolatedProject(db, deps, existing.id);
      }
      const updated = requireIsolated(db, existing.id);
      const global = getPrivateAssistantsGlobal(db);
      deps.broadcastAll({ type: 'conversations_changed', projectIds: [existing.id] });
      res.json(toDto(db, deps, updated, global, sandboxReady(deps)));
    } catch (e) {
      if (!sendErr(res, e)) throw e;
    }
  });

  app.post('/assistants/:id/restart', async (req, res) => {
    try {
      const db = deps.getDb();
      const existing = requireIsolated(db, req.params.id);
      const body = (req.body ?? {}) as { confirm?: unknown };
      if (liveOnProject(db, deps, existing.id) && body.confirm !== true) {
        throw new AssistantError('confirm_required');
      }
      await reapIsolatedProject(db, deps, existing.id);
      const updated = requireIsolated(db, existing.id);
      const global = getPrivateAssistantsGlobal(db);
      deps.broadcastAll({ type: 'conversations_changed', projectIds: [existing.id] });
      res.json(toDto(db, deps, updated, global, sandboxReady(deps)));
    } catch (e) {
      if (!sendErr(res, e)) throw e;
    }
  });

  app.get('/assistants/:id/grants', (req, res) => {
    try {
      const db = deps.getDb();
      requireIsolated(db, req.params.id);
      res.json(listGrants(db, req.params.id));
    } catch (e) {
      if (!sendErr(res, e)) throw e;
    }
  });

  app.put('/assistants/:id/grants', async (req, res) => {
    try {
      const db = deps.getDb();
      const existing = requireIsolated(db, req.params.id);
      const body = (req.body ?? {}) as { targetProjectIds?: unknown; confirm?: unknown };
      if (!Array.isArray(body.targetProjectIds) || body.targetProjectIds.some((x) => typeof x !== 'string')) {
        throw new AssistantError('bad_grant_target');
      }
      const ids = body.targetProjectIds as string[];
      const prevIds = listGrants(db, existing.id).map((g) => g.targetProjectId);
      if (
        hasWebReach(existing.isolation?.network)
        && ids.some((id) => !prevIds.includes(id))
        && !hasConfirm(body)
      ) {
        throw new AssistantError('confirm_required');
      }
      const grants = setGrants(db, existing.id, ids);
      await reapIsolatedProject(db, deps, existing.id);
      deps.broadcastAll({ type: 'conversations_changed', projectIds: [existing.id] });
      res.json(grants);
    } catch (e) {
      if (!sendErr(res, e)) throw e;
    }
  });

  app.delete('/assistants/:id/grants/:grantId', async (req, res) => {
    try {
      const db = deps.getDb();
      requireIsolated(db, req.params.id);
      if (!deleteGrant(db, req.params.id, req.params.grantId)) {
        throw new AssistantError('not_found');
      }
      await reapIsolatedProject(db, deps, req.params.id);
      deps.broadcastAll({ type: 'conversations_changed', projectIds: [req.params.id] });
      res.status(204).end();
    } catch (e) {
      if (!sendErr(res, e)) throw e;
    }
  });

  app.post('/assistants/:id/archive', async (req, res) => {
    try {
      const db = deps.getDb();
      const existing = requireIsolated(db, req.params.id);
      const wipe = (req.body ?? {} as { wipe?: unknown }).wipe === true;
      db.transaction(() => {
        setIsolatedArchived(db, existing.id, true);
        if (wipe) wipeAssistantMemories(db, existing.id);
      })();
      await reapIsolatedProject(db, deps, existing.id);
      if (wipe) {
        try { wipeSpaceContents(existing.rootPath); } catch { /* best-effort after commit */ }
      }
      const updated = requireIsolated(db, existing.id);
      const global = getPrivateAssistantsGlobal(db);
      deps.broadcastAll({ type: 'conversations_changed', projectIds: [existing.id] });
      res.json(toDto(db, deps, updated, global, sandboxReady(deps)));
    } catch (e) {
      if (!sendErr(res, e)) throw e;
    }
  });

  app.post('/assistants/:id/unarchive', async (req, res) => {
    try {
      const db = deps.getDb();
      const existing = requireIsolated(db, req.params.id);
      setIsolatedArchived(db, existing.id, false);
      ensureSpace(deps.dataDir, existing.id);
      const updated = requireIsolated(db, existing.id);
      const global = getPrivateAssistantsGlobal(db);
      deps.broadcastAll({ type: 'conversations_changed', projectIds: [existing.id] });
      res.json(toDto(db, deps, updated, global, sandboxReady(deps)));
    } catch (e) {
      if (!sendErr(res, e)) throw e;
    }
  });

  app.delete('/assistants/:id', async (req, res) => {
    try {
      const db = deps.getDb();
      const existing = requireIsolated(db, req.params.id);
      const force = req.query.force === '1' || req.query.force === 'true';
      if (helpersOnProject(db, deps, existing.id) > 0 && !force) {
        throw new AssistantError('helpers_running');
      }
      setIsolatedArchived(db, existing.id, true);
      await reapIsolatedProject(db, deps, existing.id);
      const archiveFn = deps.archiveConversation ?? archiveConversation;
      const convs = listConversations(db, existing.id, { includeArchived: true });
      const roots = convs.filter((c) => !c.parentConversationId);
      const deletedIds = convs.map((c) => c.id);
      for (const conv of roots) {
        const ok = await archiveFn(db, deps.dataDir, conv.id);
        if (!ok) throw new AssistantError('archive_failed', `failed to archive conversation ${conv.id}`);
      }
      const deleted = deleteProject(db, existing.id);
      unlinkTtsWavPaths(deleted.ttsWavPaths);
      try { removeSpaceAndHome(deps.dataDir, existing.id); } catch { /* best-effort */ }
      deps.broadcastAll({
        type: 'conversations_changed',
        projectIds: [existing.id],
        ...(deletedIds.length ? { deletedIds } : {}),
      });
      res.json({ ok: true });
    } catch (e) {
      if (!sendErr(res, e)) throw e;
    }
  });

  app.get('/assistants/:id/usage', (req, res) => {
    try {
      const existing = requireIsolated(deps.getDb(), req.params.id);
      res.json(spaceUsage(existing.rootPath));
    } catch (e) {
      if (!sendErr(res, e)) throw e;
    }
  });

  app.post('/assistants/:id/network/test', async (req, res) => {
    try {
      const db = deps.getDb();
      const existing = requireIsolated(db, req.params.id);
      const body = (req.body ?? {}) as { host?: unknown; port?: unknown };
      if (typeof body.host !== 'string' || !body.host.trim()) {
        res.status(400).json({ error: 'host and port required' });
        return;
      }
      const port = typeof body.port === 'number' ? body.port : Number(body.port);
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        res.status(400).json({ error: 'host and port required' });
        return;
      }
      const host = body.host.trim();
      const network = existing.isolation?.network ?? { public: false, private: false, localRules: [] };
      const egress = { network, modelHosts: network.allowHosts ?? [] };
      // Same answer the sandbox would give, including names it refuses without looking up.
      const early = refuseBeforeLookup(host, egress);
      if (early) {
        res.json({ allow: false, reason: early });
        return;
      }
      const lookup = deps.lookup ?? defaultLookup;
      let ip: string;
      try {
        ip = await lookup(host);
      } catch {
        res.json({ allow: false, reason: 'dns' });
        return;
      }
      // N-C: always lookup → decide; never decide on the raw operator string.
      const decision = decide(host, port, ip, egress, hubOwnAddresses());
      if (decision.allow) {
        res.json({ allow: true, ip: decision.ip, ...(decision.rule !== undefined ? { rule: decision.rule } : {}) });
        return;
      }
      res.json({ allow: false, reason: decision.reason, ip });
    } catch (e) {
      if (!sendErr(res, e)) throw e;
    }
  });
}
