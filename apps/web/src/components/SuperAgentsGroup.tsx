import { useState, useEffect } from 'react';
import type {
  AgentProfile,
  AgentStatus,
  Project,
  SuperLevel,
  SuperAgentDto,
  SuperAgentListItem,
  SuperGlobalSettings,
} from '@tierwyn/shared';
import {
  api,
  createSuperAgent,
  putSuperGrant,
  deleteSuperAgent,
  patchSuperAgent,
  type DeleteSuperError,
} from '../api.js';
import { lockedSuperProfileLabel, profilesForSuperProject } from '../superProfiles.js';
import {
  shouldShowSuperAgentsGroup,
  visibleSuperAgents,
  superRowMenu,
  superRowState,
  type SuperRowMenuItem,
} from '../superAgentsGroup.js';
import { matchesAgentInboxSearch } from '../sidebarViews.js';
import { newCoordinatorRows } from '../projectAccess.js';
import { ProjectAccessTable } from './ProjectAccessTable.js';
import { AgentInboxGroup, type AgentInboxRow } from './AgentInboxGroup.js';
import { ConfirmDialog } from './ConfirmDialog.js';
import { Modal } from './Modal.js';
import { ModelSelector } from './ModelSelector.js';

const COLLAPSE_STORAGE_KEY = 'collapsedSuperAgentsGroup';

export interface SuperAgentsGroupProps {
  agents: SuperAgentListItem[];
  global: SuperGlobalSettings;
  sandboxReady: { ok: boolean; reason?: string };
  profiles: AgentProfile[];
  activeConversationId: string | null;
  statusFor: (conversationId: string) => AgentStatus | undefined;
  onOpen: (conversationId: string) => void;
  onSettings: (superId: string) => void;
  onCreated?: (created: SuperAgentDto) => void;
  onMutated?: () => void;
  onDeleted?: (superId: string, deletedIds: string[]) => void;
  onToast?: (message: string) => void;
  /** Bump to open the create modal (e.g. sidebar header + menu). */
  createRequestTick?: number;
  searchQuery?: string;
  contentSearch?: boolean;
  contentHitIds?: ReadonlySet<string>;
  scopeProjectId?: string | null;
}

function NewSuperAgentModal({
  profiles,
  allowOtherAgents,
  sandboxReady,
  onToast,
  onClose,
  onCreated,
}: {
  profiles: AgentProfile[];
  allowOtherAgents: boolean;
  sandboxReady: boolean;
  onToast?: (message: string) => void;
  onClose: () => void;
  onCreated: (created: SuperAgentDto) => void;
}) {
  const eligibleProfiles = profilesForSuperProject(profiles, allowOtherAgents).filter((p) => p.enabled !== false);
  const [name, setName] = useState('');
  const [profileId, setProfileId] = useState<string>(() => eligibleProfiles[0]?.id ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [projects, setProjects] = useState<Project[]>([]);
  const [hosts, setHosts] = useState<{ id: string; name: string; superAccess?: boolean }[]>([]);
  const [levels, setLevels] = useState<ReadonlyMap<string, SuperLevel>>(new Map());
  const [enableNow, setEnableNow] = useState(true);

  useEffect(() => {
    api.listProjects().then(setProjects).catch(() => setError('Failed to load projects'));
    // Without host data remote projects stay blocked, which is the safe side.
    api.listRemoteHosts().then(setHosts).catch(() => {});
  }, []);

  const setLevel = (projectId: string, level: SuperLevel | null) => {
    setLevels((prev) => {
      const next = new Map(prev);
      if (level) next.set(projectId, level);
      else next.delete(projectId);
      return next;
    });
  };
  const rows = newCoordinatorRows(projects, hosts, levels);

  useEffect(() => {
    if (!profileId && eligibleProfiles.length > 0) {
      setProfileId(eligibleProfiles[0].id);
    }
  }, [profileId, eligibleProfiles]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed || trimmed.length > 60) {
      setError('Name must be between 1 and 60 characters.');
      return;
    }
    if (!profileId) {
      setError('Select an eligible model first.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await createSuperAgent({ name: trimmed, profileId });
      try {
        for (const [projectId, level] of levels) await putSuperGrant(projectId, level, res.super.id);
        if (enableNow && sandboxReady) await patchSuperAgent(res.super.id, { enabled: true });
      } catch (err) {
        onToast?.(`Created, but setup did not finish${err instanceof Error ? `: ${err.message}` : ''}. Finish it in Settings → Coordinator.`);
      }
      onCreated(res.super);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create Coordinator');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title="New Coordinator" onClose={onClose}>
      <form onSubmit={(e) => { void handleSubmit(e); }} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div className="modal-field">
          <label className="modal-label" htmlFor="new-super-name">Name</label>
          <input
            id="new-super-name"
            type="text"
            className="modal-input"
            maxLength={60}
            placeholder="e.g. Ops Coordinator"
            value={name}
            onChange={(e) => setName(e.target.value)}
            autoFocus
          />
        </div>
        <div className="modal-field">
          <span className="modal-label">Model</span>
          <ModelSelector
            profiles={eligibleProfiles}
            selectedProfileId={profileId}
            onChange={setProfileId}
            placement="bottom"
            allowEmpty
            disabled={eligibleProfiles.length === 0}
          />
        </div>
        <p className="modal-hint" style={{ margin: 0 }}>
          Delegates work across your projects. It reads the projects you choose and starts work in them with your approval.
        </p>
        {rows.length > 0 && (
          <div className="modal-field">
            <span className="modal-label">Project access</span>
            <div className="exposure-table-scroll">
              <ProjectAccessTable rows={rows} busy={busy} onChange={setLevel} />
            </div>
          </div>
        )}
        <label className="pa-checkbox-row">
          <input
            type="checkbox"
            checked={enableNow && sandboxReady}
            disabled={!sandboxReady}
            onChange={(e) => setEnableNow(e.target.checked)}
          />
          <span>
            <span className="pa-checkbox-title">Enable now</span>
            <span className="modal-hint" style={{ display: 'block' }}>
              A disabled Coordinator is managed in Settings and hidden from the sidebar.
            </span>
          </span>
        </label>
        {error && <p className="field-error" style={{ margin: 0 }}>{error}</p>}
        <div className="modal-footer">
          <button type="button" className="modal-btn" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button
            type="submit"
            className="modal-btn primary"
            disabled={busy || !name.trim() || !profileId}
          >
            {busy ? 'Creating…' : 'Create'}
          </button>
        </div>
      </form>
    </Modal>
  );
}

export function SuperAgentsGroup({
  agents,
  global,
  sandboxReady,
  profiles,
  activeConversationId,
  statusFor,
  onOpen,
  onSettings,
  onCreated,
  onMutated,
  onDeleted,
  onToast,
  createRequestTick = 0,
  searchQuery = '',
  contentSearch = false,
  contentHitIds,
  scopeProjectId = null,
}: SuperAgentsGroupProps) {
  const [showCreate, setShowCreate] = useState(false);
  useEffect(() => {
    if (createRequestTick > 0) setShowCreate(true);
  }, [createRequestTick]);
  const [renameTarget, setRenameTarget] = useState<SuperAgentListItem | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [renameBusy, setRenameBusy] = useState(false);
  const [renameError, setRenameError] = useState<string | null>(null);
  const [killConfirmTarget, setKillConfirmTarget] = useState<SuperAgentListItem | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<SuperAgentListItem | null>(null);
  const [forceDeleteTarget, setForceDeleteTarget] = useState<{ agent: SuperAgentListItem; count: number } | null>(null);
  const [busyAction, setBusyAction] = useState(false);


  const handleToggleEnabled = async (agent: SuperAgentListItem, nextEnabled: boolean) => {
    try {
      await patchSuperAgent(agent.id, { enabled: nextEnabled });
      onMutated?.();
    } catch (err) {
      onToast?.(err instanceof Error ? err.message : 'Failed to update Coordinator');
    }
  };

  const handleToggleKill = async (agent: SuperAgentListItem, nextKill: boolean) => {
    try {
      await patchSuperAgent(agent.id, { settings: { killSwitch: nextKill } });
      onMutated?.();
    } catch (err) {
      onToast?.(err instanceof Error ? err.message : 'Failed to update kill switch');
    }
  };

  const handleRenameSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!renameTarget) return;
    const trimmed = renameDraft.trim();
    if (!trimmed || trimmed.length > 60) {
      setRenameError('Name must be between 1 and 60 characters.');
      return;
    }
    if (trimmed === renameTarget.name) {
      setRenameTarget(null);
      return;
    }
    setRenameBusy(true);
    setRenameError(null);
    try {
      await patchSuperAgent(renameTarget.id, { name: trimmed });
      setRenameTarget(null);
      onMutated?.();
    } catch (err) {
      setRenameError(err instanceof Error ? err.message : 'Failed to rename Coordinator');
    } finally {
      setRenameBusy(false);
    }
  };

  const executeDelete = async (agent: SuperAgentListItem, force: boolean) => {
    setBusyAction(true);
    try {
      const res = await deleteSuperAgent(agent.id, { force });
      setDeleteTarget(null);
      setForceDeleteTarget(null);
      onDeleted?.(agent.id, res.deletedIds);
      onMutated?.();
    } catch (err) {
      const e = err as DeleteSuperError;
      if (!force && e.status === 409 && e.code === 'super_has_open_work') {
        setDeleteTarget(null);
        setForceDeleteTarget({ agent, count: e.count ?? 1 });
      } else {
        setDeleteTarget(null);
        setForceDeleteTarget(null);
        onToast?.(err instanceof Error ? err.message : 'Failed to delete Coordinator');
      }
    } finally {
      setBusyAction(false);
    }
  };

  const handleMenuAction = (agent: SuperAgentListItem, item: SuperRowMenuItem) => {
    switch (item.id) {
      case 'settings':
        onSettings(agent.id);
        break;
      case 'rename':
        setRenameTarget(agent);
        setRenameDraft(agent.name);
        setRenameError(null);
        break;
      case 'toggle_enabled':
        void handleToggleEnabled(agent, Boolean(item.nextEnabled));
        break;
      case 'toggle_kill':
        if (item.nextKill) {
          setKillConfirmTarget(agent);
        } else {
          void handleToggleKill(agent, false);
        }
        break;
      case 'delete':
        setDeleteTarget(agent);
        break;
    }
  };

  const hasSearch = searchQuery.trim().length > 0;
  const rows: AgentInboxRow[] = visibleSuperAgents(agents)
    .filter((agent) =>
      matchesAgentInboxSearch(agent, searchQuery, { contentSearch, contentHitIds, scopeProjectId }),
    )
    .map((agent) => {
    const convId = agent.conversationId;
    const selected = Boolean(convId && activeConversationId === convId);
    const liveStatus = convId ? statusFor(convId) : undefined;
    const state = superRowState(agent, global, liveStatus);
    const menuItems = superRowMenu(agent, global);
    const profile = agent.profileId
      ? profiles.find((p) => p.id === agent.profileId)
      : undefined;
    const modelLabel = profile
      ? lockedSuperProfileLabel(profile)
      : (agent.profileId ? `Coordinator · ${agent.profileId}` : 'Coordinator');

    return {
      id: agent.id,
      name: agent.name,
      conversationId: convId,
      selected,
      dot: state.dot,
      dotClass: state.dotClass,
      dotTitle: state.dotTitle,
      badge: state.badge,
      badgeTone: state.badgeTone,
      needsYouCount: state.needsYouCount,
      needsYouPill: state.needsYouPill,
      subtitle: modelLabel,
      rowTitle: `${agent.name} (${modelLabel})`,
      dataAttrs: { 'data-super-id': agent.id },
      menuItems,
      onClick: () => {
        if (convId) {
          onOpen(convId);
        } else {
          onSettings(agent.id);
        }
      },
      onMenuAction: (itemId) => {
        const item = menuItems.find((m) => m.id === itemId);
        if (item) handleMenuAction(agent, item);
      },
    };
  });

  const createModal = showCreate && (
    <NewSuperAgentModal
      profiles={profiles}
      allowOtherAgents={global.allowOtherAgents}
      sandboxReady={sandboxReady.ok}
      onToast={onToast}
      onClose={() => setShowCreate(false)}
      onCreated={(created) => {
        setShowCreate(false);
        onCreated?.(created);
        onMutated?.();
        if (created.conversationId) {
          onOpen(created.conversationId);
        }
      }}
    />
  );

  // The group hides when every Coordinator is disabled; the sidebar + menu must still create one.
  if (!shouldShowSuperAgentsGroup(agents, sandboxReady) || ((hasSearch || scopeProjectId) && rows.length === 0)) {
    return <>{createModal}</>;
  }

  return (
    <AgentInboxGroup
      title="Coordinators"
      storageKey={COLLAPSE_STORAGE_KEY}
      addLabel="New Coordinator"
      emptyText="No Coordinators yet. Click + to create one."
      headerBadge={global.killSwitch ? { label: 'Killed', tone: 'error', title: 'Global kill switch is active' } : null}
      overflowPrefix="super"
      rows={rows}
      forceExpanded={hasSearch}
      onAdd={() => setShowCreate(true)}
    >

      {createModal}

      {renameTarget && (
        <Modal title={`Rename ${renameTarget.name}`} onClose={() => setRenameTarget(null)}>
          <form onSubmit={(e) => { void handleRenameSubmit(e); }} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div className="modal-field">
              <label className="modal-label" htmlFor="rename-super-input">Display name</label>
              <input
                id="rename-super-input"
                type="text"
                className="modal-input"
                maxLength={60}
                value={renameDraft}
                onChange={(e) => setRenameDraft(e.target.value)}
                autoFocus
              />
            </div>
            {renameError && <p className="field-error" style={{ margin: 0 }}>{renameError}</p>}
            <div className="modal-footer">
              <button type="button" className="modal-btn" onClick={() => setRenameTarget(null)} disabled={renameBusy}>
                Cancel
              </button>
              <button type="submit" className="modal-btn primary" disabled={renameBusy || !renameDraft.trim()}>
                {renameBusy ? 'Saving…' : 'Save'}
              </button>
            </div>
          </form>
        </Modal>
      )}

      {killConfirmTarget && (
        <ConfirmDialog
          title={`Stop ${killConfirmTarget.name} now?`}
          body={`Stop ${killConfirmTarget.name} now? Live sessions end and pending cards expire.`}
          confirmLabel="Turn kill switch on"
          danger
          onConfirm={() => {
            const target = killConfirmTarget;
            setKillConfirmTarget(null);
            void handleToggleKill(target, true);
          }}
          onCancel={() => setKillConfirmTarget(null)}
        />
      )}

      {deleteTarget && (
        <ConfirmDialog
          title={`Delete ${deleteTarget.name}?`}
          body={`Delete ${deleteTarget.name}? Its conversation is archived to data/archive/ (restorable from Settings → Retention). Grants, cards and work-request history are removed.`}
          confirmLabel={busyAction ? 'Deleting…' : 'Delete'}
          danger
          onConfirm={() => {
            void executeDelete(deleteTarget, false);
          }}
          onCancel={() => setDeleteTarget(null)}
        />
      )}

      {forceDeleteTarget && (
        <ConfirmDialog
          title={`${forceDeleteTarget.agent.name} has open work`}
          body={`${forceDeleteTarget.agent.name} has ${forceDeleteTarget.count} open work request${forceDeleteTarget.count === 1 ? '' : 's'}. Delete anyway? Running child sessions keep running, but this Coordinator's tracking records will be removed.`}
          confirmLabel={busyAction ? 'Deleting…' : 'Delete anyway'}
          danger
          onConfirm={() => {
            void executeDelete(forceDeleteTarget.agent, true);
          }}
          onCancel={() => setForceDeleteTarget(null)}
        />
      )}
    </AgentInboxGroup>
  );
}
