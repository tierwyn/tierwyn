import { useState, useEffect, type ReactNode } from 'react';
import type {
  AgentStatus,
  AssistantDto,
  PrivateAssistantsGlobal,
  Project,
} from '@tierwyn/shared';
import {
  archiveAssistant,
  deleteAssistant,
  getAssistantUsage,
  patchAssistant,
  unarchiveAssistant,
} from '../api.js';
import {
  assistantRowMenu,
  assistantRowState,
  assistantRowSubtitle,
  visibleAssistants,
} from '../privateAssistantsGroup.js';
import { matchesAgentInboxSearch } from '../sidebarViews.js';
import { AgentInboxGroup, type AgentInboxRow } from './AgentInboxGroup.js';
import { ConfirmDialog } from './ConfirmDialog.js';
import { Modal } from './Modal.js';
import { NewPrivateAssistantModal } from './NewPrivateAssistantModal.js';

const COLLAPSE_STORAGE_KEY = 'collapsedPrivateAssistantsGroup';

export interface PrivateAssistantsGroupProps {
  assistants: AssistantDto[];
  global: PrivateAssistantsGlobal;
  projects: Project[];
  activeConversationId: string | null;
  statusFor: (conversationId: string) => AgentStatus | undefined;
  onOpenConversation: (conversationId: string) => void;
  onOpenSettings: (assistantId: string) => void;
  onMutated: () => void;
  onDeleted?: (assistantId: string, deletedIds: string[]) => void;
  onToast?: (message: string) => void;
  /** Bump to open the create modal (e.g. New Project footer link). */
  createRequestTick?: number;
  /** Rendered after the assistant rows (e.g. the Grok Bots system project). */
  trailing?: ReactNode;
  searchQuery?: string;
  contentSearch?: boolean;
  contentHitIds?: ReadonlySet<string>;
  scopeProjectId?: string | null;
}

export function PrivateAssistantsGroup({
  assistants,
  global,
  projects,
  activeConversationId,
  statusFor,
  onOpenConversation,
  onOpenSettings,
  onMutated,
  onDeleted,
  onToast,
  createRequestTick = 0,
  trailing,
  searchQuery = '',
  contentSearch = false,
  contentHitIds,
  scopeProjectId = null,
}: PrivateAssistantsGroupProps) {
  const [showCreate, setShowCreate] = useState(false);
  useEffect(() => {
    if (createRequestTick > 0) setShowCreate(true);
  }, [createRequestTick]);

  const [archiveTarget, setArchiveTarget] = useState<{
    assistant: AssistantDto;
    files: number;
    bytes: number;
  } | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<{
    assistant: AssistantDto;
    files: number;
    bytes: number;
  } | null>(null);
  const [forceDeleteTarget, setForceDeleteTarget] = useState<AssistantDto | null>(null);
  const [busyAction, setBusyAction] = useState(false);

  const openArchivePrompt = async (assistant: AssistantDto) => {
    try {
      const usage = await getAssistantUsage(assistant.id);
      setArchiveTarget({ assistant, files: usage.files, bytes: usage.bytes });
    } catch {
      setArchiveTarget({ assistant, files: 0, bytes: 0 });
    }
  };

  const openDeletePrompt = async (assistant: AssistantDto) => {
    try {
      const usage = await getAssistantUsage(assistant.id);
      setDeleteTarget({ assistant, files: usage.files, bytes: usage.bytes });
    } catch {
      setDeleteTarget({ assistant, files: 0, bytes: 0 });
    }
  };

  const handleToggleEnabled = async (assistant: AssistantDto, nextEnabled: boolean) => {
    try {
      await patchAssistant(assistant.id, {
        isolation: { ...assistant.isolation, enabled: nextEnabled },
      });
      onMutated();
    } catch (err) {
      onToast?.(err instanceof Error ? err.message : 'Failed to update assistant');
    }
  };

  const handleKeepArchive = async () => {
    if (!archiveTarget) return;
    setBusyAction(true);
    try {
      await archiveAssistant(archiveTarget.assistant.id);
      setArchiveTarget(null);
      onMutated();
    } catch (err) {
      onToast?.(err instanceof Error ? err.message : 'Failed to archive assistant');
    } finally {
      setBusyAction(false);
    }
  };

  const handleWipeArchive = async () => {
    if (!archiveTarget) return;
    setBusyAction(true);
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
      setBusyAction(false);
    }
  };

  const handleUnarchive = async (id: string) => {
    try {
      await unarchiveAssistant(id);
      onMutated();
    } catch (err) {
      onToast?.(err instanceof Error ? err.message : 'Failed to unarchive assistant');
    }
  };

  const executeDelete = async (assistant: AssistantDto, force: boolean) => {
    setBusyAction(true);
    try {
      await deleteAssistant(assistant.id, { force });
      setDeleteTarget(null);
      setForceDeleteTarget(null);
      onDeleted?.(assistant.id, assistant.conversationId ? [assistant.conversationId] : []);
      onMutated();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to delete assistant';
      if (!force && msg.includes('helpers_running')) {
        setDeleteTarget(null);
        setForceDeleteTarget(assistant);
      } else {
        setDeleteTarget(null);
        setForceDeleteTarget(null);
        onToast?.(
          msg.includes('archive_failed')
            ? 'Archive failed; assistant was left archived.'
            : msg,
        );
        onMutated();
      }
    } finally {
      setBusyAction(false);
    }
  };

  const hasSearch = searchQuery.trim().length > 0;
  const shown = visibleAssistants(assistants).filter((a) =>
    matchesAgentInboxSearch(a, searchQuery, { contentSearch, contentHitIds, scopeProjectId }),
  );
  const rows: AgentInboxRow[] = shown.map((assistant) => {
    const convId = assistant.conversationId;
    const selected = Boolean(convId && activeConversationId === convId);
    const liveStatus = convId ? statusFor(convId) : undefined;
    const state = assistantRowState(assistant, global, liveStatus);
    const subtitle = assistantRowSubtitle(assistant);
    const menuItems = assistantRowMenu(assistant);

    return {
      id: assistant.id,
      name: assistant.name,
      conversationId: convId,
      selected,
      dot: state.dot,
      dotClass: state.dotClass,
      dotTitle: state.dotTitle,
      badge: state.badge,
      badgeTone: state.badgeTone,
      subtitle,
      rowTitle: `${assistant.name} (${subtitle})`,
      dataAttrs: { 'data-assistant-id': assistant.id },
      menuItems,
      onClick: () => {
        if (convId) {
          onOpenConversation(convId);
        } else {
          onOpenSettings(assistant.id);
        }
      },
      onMenuAction: (itemId) => {
        switch (itemId) {
          case 'settings':
            onOpenSettings(assistant.id);
            break;
          case 'toggle_enabled':
            void handleToggleEnabled(assistant, !assistant.enabled);
            break;
          case 'archive':
            void openArchivePrompt(assistant);
            break;
          case 'unarchive':
            void handleUnarchive(assistant.id);
            break;
          case 'delete':
            void openDeletePrompt(assistant);
            break;
        }
      },
    };
  });

  const emptyText = assistants.length > 0 && shown.length === 0
    ? 'All assistants are disabled or archived. Manage them in Settings.'
    : 'No Assistants yet. Click + to create one.';

  if ((hasSearch || scopeProjectId) && rows.length === 0 && !trailing) {
    return null;
  }

  return (
    <AgentInboxGroup
      title="Assistants"
      headerTitle="A general-purpose assistant in its own sealed folder. It sees nothing else unless you allow it."
      storageKey={COLLAPSE_STORAGE_KEY}
      addLabel="New Assistant"
      emptyText={emptyText}
      groupClassName="pa-group"
      headerBadge={global.killSwitch ? { label: 'Killed', tone: 'error', title: 'Global kill switch is active' } : null}
      overflowPrefix="assistant"
      rows={rows}
      trailing={trailing}
      forceExpanded={hasSearch}
      onAdd={() => setShowCreate(true)}
    >
      {showCreate && (
        <NewPrivateAssistantModal
          projects={projects}
          global={global}
          onClose={() => setShowCreate(false)}
          onCreated={(created, opts) => {
            setShowCreate(false);
            onMutated();
            if (created.conversationId) {
              onOpenConversation(created.conversationId);
            } else {
              onOpenSettings(created.id);
            }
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
              Wiping is irreversible. If wiping fails, the assistant is left archived.
            </p>
            <div className="modal-footer">
              <button
                type="button"
                disabled={busyAction}
                onClick={() => void handleWipeArchive()}
                className="modal-btn danger"
              >
                Wipe files and memories
              </button>
              <button
                type="button"
                disabled={busyAction}
                onClick={() => void handleKeepArchive()}
                className="modal-btn primary"
              >
                Keep
              </button>
            </div>
          </div>
        </Modal>
      )}

      {deleteTarget && (
        <ConfirmDialog
          title={`Delete ${deleteTarget.assistant.name}?`}
          body={`Delete ${deleteTarget.assistant.name}? Its conversation is archived to data/archive/ (restorable from Settings → Retention). Its folder (${deleteTarget.files} files, ${(deleteTarget.bytes / (1024 * 1024)).toFixed(1)} MB), grants, and memories are permanently removed.`}
          confirmLabel={busyAction ? 'Deleting…' : 'Delete'}
          danger
          busy={busyAction}
          onConfirm={() => {
            void executeDelete(deleteTarget.assistant, false);
          }}
          onCancel={() => setDeleteTarget(null)}
        />
      )}

      {forceDeleteTarget && (
        <ConfirmDialog
          title={`${forceDeleteTarget.name} has running helpers`}
          body={`${forceDeleteTarget.name} still has running helper sessions. Stop them and delete anyway?`}
          confirmLabel={busyAction ? 'Deleting…' : 'Delete anyway'}
          danger
          busy={busyAction}
          onConfirm={() => {
            void executeDelete(forceDeleteTarget, true);
          }}
          onCancel={() => setForceDeleteTarget(null)}
        />
      )}
    </AgentInboxGroup>
  );
}
