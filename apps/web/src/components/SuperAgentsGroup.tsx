import { useState, useEffect, useCallback } from 'react';
import type {
  AgentProfile,
  AgentStatus,
  SuperAgentDto,
  SuperAgentListItem,
  SuperGlobalSettings,
} from '@tierwyn/shared';
import {
  createSuperAgent,
  deleteSuperAgent,
  patchSuperAgent,
  type DeleteSuperError,
} from '../api.js';
import { lockedSuperProfileLabel, profilesForSuperProject } from '../superProfiles.js';
import {
  shouldShowSuperAgentsGroup,
  superRowMenu,
  superRowState,
  type SuperRowMenuItem,
} from '../superAgentsGroup.js';
import { ConvOverflowMenu, type OverflowPos } from './ConvOverflowMenu.js';
import { ConfirmDialog } from './ConfirmDialog.js';
import { Modal } from './Modal.js';

const COLLAPSE_STORAGE_KEY = 'collapsedSuperAgentsGroup';

function readCollapsed(): boolean {
  try {
    return localStorage.getItem(COLLAPSE_STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
}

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
}

function NewSuperAgentModal({
  profiles,
  allowOtherAgents,
  onClose,
  onCreated,
}: {
  profiles: AgentProfile[];
  allowOtherAgents: boolean;
  onClose: () => void;
  onCreated: (created: SuperAgentDto) => void;
}) {
  const eligibleProfiles = profilesForSuperProject(profiles, allowOtherAgents).filter((p) => p.enabled !== false);
  const [name, setName] = useState('');
  const [profileId, setProfileId] = useState<string>(() => eligibleProfiles[0]?.id ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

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
      onCreated(res.super);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create Super Agent');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title="New Super Agent" onClose={onClose}>
      <form onSubmit={(e) => { void handleSubmit(e); }} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div className="modal-field">
          <label className="modal-label" htmlFor="new-super-name">Name</label>
          <input
            id="new-super-name"
            type="text"
            className="modal-input"
            maxLength={60}
            placeholder="e.g. Ops Overseer"
            value={name}
            onChange={(e) => setName(e.target.value)}
            autoFocus
          />
        </div>
        <div className="modal-field">
          <label className="modal-label" htmlFor="new-super-model">Model</label>
          <select
            id="new-super-model"
            className="modal-input"
            value={profileId}
            onChange={(e) => setProfileId(e.target.value)}
          >
            {eligibleProfiles.length === 0 && <option value="">No eligible models available</option>}
            {eligibleProfiles.map((p) => (
              <option key={p.id} value={p.id}>
                {p.label}
              </option>
            ))}
          </select>
        </div>
        <p className="modal-hint" style={{ margin: 0 }}>
          Created disabled: grant projects and enable it in Settings.
        </p>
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
}: SuperAgentsGroupProps) {
  const [collapsed, setCollapsed] = useState<boolean>(readCollapsed);
  const [overflowPos, setOverflowPos] = useState<OverflowPos | null>(null);
  const [showCreate, setShowCreate] = useState(false);
  const [renameTarget, setRenameTarget] = useState<SuperAgentListItem | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [renameBusy, setRenameBusy] = useState(false);
  const [renameError, setRenameError] = useState<string | null>(null);
  const [killConfirmTarget, setKillConfirmTarget] = useState<SuperAgentListItem | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<SuperAgentListItem | null>(null);
  const [forceDeleteTarget, setForceDeleteTarget] = useState<{ agent: SuperAgentListItem; count: number } | null>(null);
  const [busyAction, setBusyAction] = useState(false);

  const toggleCollapse = useCallback(() => {
    setCollapsed((prev) => {
      const next = !prev;
      try { localStorage.setItem(COLLAPSE_STORAGE_KEY, String(next)); } catch { /* ignore */ }
      return next;
    });
  }, []);

  const toggleOverflow = useCallback((id: string, btn: HTMLElement) => {
    setOverflowPos((prev) => {
      if (prev?.id === id) return null;
      const r = btn.getBoundingClientRect();
      return {
        id,
        triggerRect: {
          top: r.top,
          bottom: r.bottom,
          left: r.left,
          right: r.right,
          width: r.width,
          height: r.height,
        },
      };
    });
  }, []);

  const closeOverflow = useCallback(() => setOverflowPos(null), []);

  if (!shouldShowSuperAgentsGroup(agents, sandboxReady)) {
    return null;
  }

  const handleToggleEnabled = async (agent: SuperAgentListItem, nextEnabled: boolean) => {
    try {
      await patchSuperAgent(agent.id, { enabled: nextEnabled });
      onMutated?.();
    } catch (err) {
      onToast?.(err instanceof Error ? err.message : 'Failed to update Super Agent');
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
      setRenameError(err instanceof Error ? err.message : 'Failed to rename Super Agent');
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
        onToast?.(err instanceof Error ? err.message : 'Failed to delete Super Agent');
      }
    } finally {
      setBusyAction(false);
    }
  };

  const handleMenuAction = (agent: SuperAgentListItem, item: SuperRowMenuItem) => {
    closeOverflow();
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

  return (
    <div className="project-group super-agents-group">
      <div className="project-header super-agents-header">
        <button
          type="button"
          className="project-header-toggle super-agents-header-toggle"
          onClick={toggleCollapse}
          aria-expanded={!collapsed}
          title={collapsed ? 'Expand Super Agents' : 'Collapse Super Agents'}
        >
          <span
            className={`pinned-group-chevron${collapsed ? ' pinned-group-chevron--collapsed' : ''}`}
            aria-hidden="true"
          >
            ▾
          </span>
          <span className="project-name super-agents-header-name">Super Agents</span>
          {global.killSwitch && (
            <span className="super-agent-badge super-agent-badge--error" title="Global kill switch is active">
              Killed
            </span>
          )}
        </button>
        <div className="project-actions super-agents-actions">
          <button
            type="button"
            className="sidebar-add super-agents-add-btn"
            aria-label="New Super Agent"
            title="New Super Agent"
            onClick={(e) => {
              e.stopPropagation();
              setShowCreate(true);
            }}
          >
            +
          </button>
        </div>
      </div>

      {!collapsed && (
        <div className="conversation-list super-agents-list">
          {agents.length === 0 ? (
            <div className="super-agents-empty">
              No Super Agents yet. Click + to create one.
            </div>
          ) : (
            agents.map((agent) => {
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
                : (agent.profileId ? `Super · ${agent.profileId}` : 'Super');

              return (
                <div
                  key={agent.id}
                  data-super-id={agent.id}
                  className={`conversation-row super-agent-row${selected ? ' selected' : ''}${state.dot === 'waiting' ? ' conversation-row--waiting' : ''}${state.dot === 'error' ? ' conversation-row--error' : ''}`}
                >
                  <button
                    type="button"
                    className={`conversation-item${selected ? ' active' : ''}`}
                    title={`${agent.name} (${modelLabel})`}
                    onClick={() => {
                      if (convId) {
                        onOpen(convId);
                      } else {
                        onSettings(agent.id);
                      }
                    }}
                  >
                    <span className="conversation-item-line">
                      <span
                        className={state.dotClass}
                        style={{ display: 'inline-block', flexShrink: 0 }}
                        title={state.dotTitle}
                      />
                      <span className="conversation-title-text">{agent.name}</span>
                      {state.needsYouPill && (
                        <span
                          className="needs-you-pill super-agent-needs-you-pill"
                          title={`${state.needsYouCount} item(s) need you`}
                        >
                          {state.needsYouPill}
                        </span>
                      )}
                      {state.badge && (
                        <span
                          className={`super-agent-badge super-agent-badge--${state.badgeTone}`}
                        >
                          {state.badge}
                        </span>
                      )}
                    </span>
                    <span className="conversation-desc super-agent-model-badge">
                      {modelLabel}
                    </span>
                  </button>

                  <ConvOverflowMenu
                    convId={`super:${agent.id}`}
                    pos={overflowPos}
                    onToggle={toggleOverflow}
                    onClose={closeOverflow}
                  >
                    {menuItems.map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        className={`dropdown-item${item.danger ? ' danger' : ''}`}
                        role="menuitem"
                        disabled={item.disabled}
                        title={item.title}
                        onClick={(e) => {
                          e.stopPropagation();
                          handleMenuAction(agent, item);
                        }}
                      >
                        {item.label}
                      </button>
                    ))}
                  </ConvOverflowMenu>
                </div>
              );
            })
          )}
        </div>
      )}

      {showCreate && (
        <NewSuperAgentModal
          profiles={profiles}
          allowOtherAgents={global.allowOtherAgents}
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
      )}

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
          body={`${forceDeleteTarget.agent.name} has ${forceDeleteTarget.count} open work request${forceDeleteTarget.count === 1 ? '' : 's'}. Delete anyway? Running child sessions keep running, but this Super Agent's tracking records will be removed.`}
          confirmLabel={busyAction ? 'Deleting…' : 'Delete anyway'}
          danger
          onConfirm={() => {
            void executeDelete(forceDeleteTarget.agent, true);
          }}
          onCancel={() => setForceDeleteTarget(null)}
        />
      )}
    </div>
  );
}
