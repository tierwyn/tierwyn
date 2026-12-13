import { useState, useCallback, useEffect } from 'react';
import type {
  AgentProfile,
  AgentStatus,
  AssistantDto,
  Conversation,
  PrivateAssistantsGlobal,
  Project,
} from '@tierwyn/shared';
import {
  archiveAssistant,
  getAssistantUsage,
  unarchiveAssistant,
} from '../api.js';
import { Modal } from './Modal.js';
import { NewPrivateAssistantModal } from './NewPrivateAssistantModal.js';

const COLLAPSE_STORAGE_KEY = 'collapsedPrivateAssistantsGroup';

function readCollapsed(): boolean {
  try {
    return localStorage.getItem(COLLAPSE_STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
}

function statusPill(status: AssistantDto['status']): { label: string; cls: string } {
  switch (status) {
    case 'running':
      return { label: 'Running', cls: 'pa-status-pill--running' };
    case 'killed':
      return { label: 'Killed', cls: 'pa-status-pill--killed' };
    case 'killed_global':
      return { label: 'Killed (global)', cls: 'pa-status-pill--killed' };
    case 'sandbox_unavailable':
      return { label: 'Sandbox unavailable', cls: 'pa-status-pill--warn' };
    case 'archived':
      return { label: 'Archived', cls: 'pa-status-pill--archived' };
    case 'ready':
    default:
      return { label: 'Ready', cls: 'pa-status-pill--ready' };
  }
}

export interface PrivateAssistantsGroupProps {
  assistants: AssistantDto[];
  global: PrivateAssistantsGlobal;
  profiles?: AgentProfile[];
  projects: Project[];
  conversationsByProject: Record<string, Conversation[]>;
  activeConversationId: string | null;
  statusFor: (conversationId: string) => AgentStatus | undefined;
  onOpenConversation: (conversationId: string) => void;
  onNewChat: (assistantId: string) => void;
  onOpenSettings: (assistantId: string) => void;
  onMutated: () => void;
  onToast?: (message: string) => void;
  /** Bump to open the create modal (e.g. New Project footer link). */
  createRequestTick?: number;
}

export function PrivateAssistantsGroup({
  assistants,
  global,
  projects,
  conversationsByProject,
  activeConversationId,
  statusFor,
  onOpenConversation,
  onNewChat,
  onOpenSettings,
  onMutated,
  onToast,
  createRequestTick = 0,
}: PrivateAssistantsGroupProps) {
  const [collapsed, setCollapsed] = useState<boolean>(readCollapsed);
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const [showCreate, setShowCreate] = useState(false);
  useEffect(() => {
    if (createRequestTick > 0) setShowCreate(true);
  }, [createRequestTick]);
  const [menuId, setMenuId] = useState<string | null>(null);
  const [archiveTarget, setArchiveTarget] = useState<{
    assistant: AssistantDto;
    files: number;
    bytes: number;
  } | null>(null);
  const [archiveBusy, setArchiveBusy] = useState(false);

  const toggleGroup = useCallback(() => {
    setCollapsed((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(COLLAPSE_STORAGE_KEY, String(next));
      } catch {
        // ignore
      }
      return next;
    });
  }, []);

  const toggleRow = (id: string) => {
    setExpandedIds((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const openArchivePrompt = async (assistant: AssistantDto) => {
    setMenuId(null);
    try {
      const usage = await getAssistantUsage(assistant.id);
      setArchiveTarget({ assistant, files: usage.files, bytes: usage.bytes });
    } catch {
      setArchiveTarget({ assistant, files: 0, bytes: 0 });
    }
  };

  const handleKeepArchive = async () => {
    if (!archiveTarget) return;
    setArchiveBusy(true);
    try {
      await archiveAssistant(archiveTarget.assistant.id);
      setArchiveTarget(null);
      onMutated();
    } catch (err) {
      onToast?.(err instanceof Error ? err.message : 'Failed to archive assistant');
    } finally {
      setArchiveBusy(false);
    }
  };

  const handleWipeArchive = async () => {
    if (!archiveTarget) return;
    setArchiveBusy(true);
    try {
      await archiveAssistant(archiveTarget.assistant.id, { wipe: true });
      setArchiveTarget(null);
      onMutated();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to archive assistant';
      onToast?.(
        msg.includes('archive_failed')
          ? 'Folder wipe failed; assistant was left archived.'
          : msg,
      );
      setArchiveTarget(null);
      onMutated();
    } finally {
      setArchiveBusy(false);
    }
  };

  const handleUnarchive = async (id: string) => {
    setMenuId(null);
    try {
      await unarchiveAssistant(id);
      onMutated();
    } catch (err) {
      onToast?.(err instanceof Error ? err.message : 'Failed to unarchive assistant');
    }
  };

  return (
    <div className="project-group pa-group">
      <div className="project-header pa-group-header">
        <button
          type="button"
          onClick={toggleGroup}
          aria-expanded={!collapsed}
          title="A general-purpose assistant in its own sealed folder. It sees nothing else unless you allow it."
          className="project-header-toggle"
        >
          <span
            className={`pinned-group-chevron${collapsed ? ' pinned-group-chevron--collapsed' : ''}`}
            aria-hidden="true"
          >
            ▾
          </span>
          <span className="project-name">Private Assistants</span>
        </button>
        <div className="project-actions">
          <button
            type="button"
            onClick={() => setShowCreate(true)}
            title="New Private Assistant"
            aria-label="New Private Assistant"
            className="sidebar-add"
          >
            +
          </button>
        </div>
      </div>

      {!collapsed && (
        <div className="conversation-list pa-list">
          {assistants.map((a) => {
            const convs = conversationsByProject[a.id] ?? [];
            const isExpanded = !!expandedIds[a.id];
            const pill = statusPill(a.status);
            const hasActiveConv = convs.some((c) => c.id === activeConversationId);
            const capId = a.isolation.defaultProfileId ?? 'minimal';
            const hasPlugins = capId !== 'minimal';

            return (
              <div key={a.id} className="pa-item">
                <div className={`pa-row${hasActiveConv ? ' is-active' : ''}`}>
                  <button
                    type="button"
                    onClick={() => toggleRow(a.id)}
                    className="pa-row-btn"
                  >
                    <span className="pa-row-chevron">{isExpanded ? '▾' : '▸'}</span>
                    <span className="pa-row-name">{a.name}</span>
                    <span className="pa-row-icons">
                      {a.isolation.network.public && <span title="Public internet">🌐</span>}
                      {a.isolation.network.private && <span title="Local network">🏠</span>}
                      {hasPlugins && <span title="Plugins enabled">🧩</span>}
                      {a.grants.length > 0 && (
                        <span title={`${a.grants.length} readable project(s)`}>
                          📁{a.grants.length}
                        </span>
                      )}
                    </span>
                  </button>

                  <div className="pa-row-actions">
                    <span className={`pa-status-pill ${pill.cls}`}>
                      {pill.label}
                    </span>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setExpandedIds((prev) => ({ ...prev, [a.id]: true }));
                        onNewChat(a.id);
                      }}
                      title="New chat"
                      className="pa-row-action-btn"
                    >
                      +
                    </button>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setMenuId((prev) => (prev === a.id ? null : a.id));
                      }}
                      title="Assistant options"
                      className="pa-row-action-btn"
                    >
                      ⋯
                    </button>
                  </div>
                </div>

                {menuId === a.id && (
                  <div className="pa-menu">
                    <button
                      type="button"
                      onClick={() => {
                        setMenuId(null);
                        setExpandedIds((prev) => ({ ...prev, [a.id]: true }));
                        onNewChat(a.id);
                      }}
                      className="pa-menu-item"
                    >
                      New chat
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setMenuId(null);
                        onOpenSettings(a.id);
                      }}
                      className="pa-menu-item"
                    >
                      Settings…
                    </button>
                    {a.archived ? (
                      <button
                        type="button"
                        onClick={() => void handleUnarchive(a.id)}
                        className="pa-menu-item"
                      >
                        Unarchive
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => void openArchivePrompt(a)}
                        className="pa-menu-item is-warn"
                      >
                        Archive…
                      </button>
                    )}
                  </div>
                )}

                {isExpanded && (
                  <div className="pa-conv-list">
                    {convs.length === 0 ? (
                      <div className="pa-conv-empty">
                        No chats yet
                      </div>
                    ) : (
                      convs.map((c) => {
                        const st = statusFor(c.id);
                        return (
                          <button
                            key={c.id}
                            type="button"
                            onClick={() => onOpenConversation(c.id)}
                            className={`pa-conv-item${c.id === activeConversationId ? ' is-active' : ''}`}
                          >
                            <span className="pa-conv-title">{c.title || 'New chat'}</span>
                            {st === 'running' && (
                              <span className="pa-conv-dot" />
                            )}
                          </button>
                        );
                      })
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {showCreate && (
        <NewPrivateAssistantModal
          projects={projects}
          global={global}
          onClose={() => setShowCreate(false)}
          onCreated={(created, opts) => {
            setShowCreate(false);
            onMutated();
            onNewChat(created.id);
            if (opts?.grantError) onToast?.(opts.grantError);
          }}
          onOpenSettings={() => {
            if (assistants[0]) onOpenSettings(assistants[0].id);
          }}
        />
      )}

      {archiveTarget && (
        <Modal title={`Archive ${archiveTarget.assistant.name}?`} onClose={() => setArchiveTarget(null)}>
          <div className="pa-modal-form">
            <p className="pa-modal-text">
              Also wipe its folder ({archiveTarget.files} files,{' '}
              {(archiveTarget.bytes / (1024 * 1024)).toFixed(1)} MB) and its memories?
            </p>
            <p className="modal-hint" style={{ margin: 0 }}>
              Wiping and deleting is irreversible. If wiping fails, the assistant is left archived.
            </p>
            <div className="modal-footer">
              <button
                type="button"
                disabled={archiveBusy}
                onClick={() => void handleWipeArchive()}
                className="modal-btn danger"
              >
                Wipe files and memories
              </button>
              <button
                type="button"
                disabled={archiveBusy}
                onClick={() => void handleKeepArchive()}
                className="modal-btn primary"
              >
                Keep
              </button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}
