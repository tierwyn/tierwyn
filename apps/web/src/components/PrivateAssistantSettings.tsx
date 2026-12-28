import { useState, useEffect, useMemo, useCallback } from 'react';
import {
  ASSISTANT_TRIFECTA_CONFIRM,
  hasWebReach,
  type IsolationSettings,
  DEFAULT_SUPER_MASKS,
  FALLBACK_CAPABILITY_PROFILE_ID,
  ISOLATED_IDLE_RESET_DEFAULT_MINUTES,
  ISOLATED_IDLE_RESET_MAX_MINUTES,
  SUPER_ALWAYS_MASKS,
  SUPER_COMPACT_AT_TOKENS,
  type AssistantDto,
  type CapabilityProfile,
  type LocalRule,
  type PrivateAssistantsGlobal,
  type Project,
} from '@tierwyn/shared';
import {
  api,
  ApiError,
  archiveAssistant,
  deleteAssistant,
  getAssistantAdapters,
  getAssistantNetworkSuggestions,
  getAssistants,
  getAssistantUsage,
  patchAssistant,
  putAssistantGrants,
  restartAssistantSandbox,
  saveAssistantGlobalSettings,
  unarchiveAssistant,
  type AssistantAdapterSupported,
  type AssistantAdapterUnsupported,
  type AssistantUsage,
  testAssistantNetwork,
} from '../api.js';
import { summariseReach } from '../assistantSummary.js';
import { assistantRows } from '../projectAccess.js';
import { ProjectAccessTable } from './ProjectAccessTable.js';
import { ConfirmDialog } from './ConfirmDialog.js';
import { LocalRulesEditor } from './LocalRulesEditor.js';
import { AllowedSitesEditor } from './AllowedSitesEditor.js';
import { freshAssistant, rebase, withId } from '../assistantFresh.js';
import { Modal } from './Modal.js';
import { SelectDropdown } from './SelectDropdown.js';

export interface PrivateAssistantSettingsProps {
  assistantId?: string | null;
  projects?: Project[];
  onChanged?: () => void;
}

const DEFAULT_GLOBAL: PrivateAssistantsGlobal = {
  killSwitch: false,
  allowBypassOnly: true,
};

type PendingTrifecta =
  | { kind: 'public' }
  | { kind: 'site'; host: string }
  | { kind: 'grant'; projectId: string; projectName: string };

function assistantStatusPill(
  assistant: Pick<AssistantDto, 'enabled' | 'archived' | 'status'>,
  globalKill: boolean,
  sandboxOk: boolean,
): { label: string; tone: 'error' | 'muted' | 'ok' } {
  if (assistant.archived || assistant.status === 'archived') return { label: 'Archived', tone: 'muted' };
  if (globalKill || assistant.status === 'killed_global') return { label: 'Killed (global)', tone: 'error' };
  if (assistant.status === 'killed') return { label: 'Killed', tone: 'error' };
  if (!sandboxOk || assistant.status === 'sandbox_unavailable') return { label: 'Sandbox unavailable', tone: 'muted' };
  if (!assistant.enabled || assistant.status === 'disabled') return { label: 'Disabled', tone: 'muted' };
  if (assistant.status === 'running') return { label: 'Running', tone: 'ok' };
  return { label: 'Ready', tone: 'ok' };
}

export function normalizeAssistantGlobal(
  raw: Partial<PrivateAssistantsGlobal> | null | undefined,
  fallback: PrivateAssistantsGlobal = DEFAULT_GLOBAL,
): PrivateAssistantsGlobal {
  if (!raw || typeof raw !== 'object') return fallback;
  return {
    killSwitch: typeof raw.killSwitch === 'boolean' ? raw.killSwitch : fallback.killSwitch,
    allowBypassOnly: typeof raw.allowBypassOnly === 'boolean' ? raw.allowBypassOnly : fallback.allowBypassOnly,
  };
}

export function normalizeAssistantDto(raw: Partial<AssistantDto> & { id: string }): AssistantDto {
  const iso = raw.isolation && typeof raw.isolation === 'object' ? raw.isolation : undefined;
  const net = iso?.network && typeof iso.network === 'object' ? iso.network : undefined;
  return {
    id: raw.id,
    name: typeof raw.name === 'string' && raw.name ? raw.name : raw.id,
    rootPath: typeof raw.rootPath === 'string' ? raw.rootPath : '',
    conversationId: typeof raw.conversationId === 'string' ? raw.conversationId : null,
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : iso?.enabled !== false,
    archived: raw.archived === true,
    isolation: {
      ...iso,
      network: {
        public: net?.public === true,
        private: net?.private === true,
        localRules: Array.isArray(net?.localRules) ? net.localRules : [],
        allowHosts: Array.isArray(net?.allowHosts) ? net.allowHosts : [],
      },
      masks: Array.isArray(iso?.masks) ? iso.masks : [],
      enabled: typeof iso?.enabled === 'boolean' ? iso.enabled : true,
      idleResetMinutes:
        typeof iso?.idleResetMinutes === 'number'
          ? iso.idleResetMinutes
          : ISOLATED_IDLE_RESET_DEFAULT_MINUTES,
      ...(typeof iso?.compactAtTokens === 'number' ? { compactAtTokens: iso.compactAtTokens } : {}),
    },
    grants: Array.isArray(raw.grants) ? raw.grants : [],
    conversationCount: typeof raw.conversationCount === 'number' ? raw.conversationCount : 0,
    status: raw.status ?? 'ready',
  };
}

/** The server decides whether a turn is live: the page's status may be older than the turn. */
export async function stopSandbox(id: string, confirm: boolean): Promise<'stopped' | 'needs_confirm'> {
  try {
    await restartAssistantSandbox(id, confirm);
    return 'stopped';
  } catch (err) {
    if (!confirm && err instanceof ApiError && err.code === 'confirm_required') return 'needs_confirm';
    throw err;
  }
}

export function PrivateAssistantSettings({
  assistantId: initialAssistantId,
  projects,
  onChanged,
}: PrivateAssistantSettingsProps) {
  const [assistants, setAssistants] = useState<AssistantDto[]>([]);
  const [loadedProjects, setLoadedProjects] = useState<Project[]>([]);
  const [global, setGlobal] = useState<PrivateAssistantsGlobal>(DEFAULT_GLOBAL);
  const [sandboxReady, setSandboxReady] = useState<{ ok: boolean; reason?: string }>({ ok: true });
  const [supported, setSupported] = useState<AssistantAdapterSupported[]>([]);
  const [unsupported, setUnsupported] = useState<AssistantAdapterUnsupported[]>([]);
  const [capabilityProfiles, setCapabilityProfiles] = useState<CapabilityProfile[]>([]);
  const [selectedId, setSelectedId] = useState<string>(initialAssistantId ?? '');
  const [usage, setUsage] = useState<AssistantUsage | null>(null);

  const [nameDraft, setNameDraft] = useState('');
  const [idleResetDraft, setIdleResetDraft] = useState('');
  const [compactAtDraft, setCompactAtDraft] = useState('');
  const [newMask, setNewMask] = useState('');

  const [pendingTrifecta, setPendingTrifecta] = useState<PendingTrifecta | null>(null);
  const [trifectaInput, setTrifectaInput] = useState('');
  const [trifectaError, setTrifectaError] = useState<string | null>(null);

  const [showGlobalKillConfirm, setShowGlobalKillConfirm] = useState(false);
  const [showRevokeConfirm, setShowRevokeConfirm] = useState(false);
  const [showArchiveModal, setShowArchiveModal] = useState(false);
  const [restartConfirmId, setRestartConfirmId] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmForceDelete, setConfirmForceDelete] = useState(false);

  const [error, setError] = useState<string | null>(null);
  const [stoppedId, setStoppedId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [restarting, setRestarting] = useState(false);

  const begin = () => {
    setBusy(true);
    setError(null);
    setStoppedId(null);
  };

  const load = useCallback(async (opts?: { preserveError?: boolean }) => {
    try {
      const [listRes, adaptersRes] = await Promise.all([
        getAssistants(),
        getAssistantAdapters(),
      ]);
      const nextAssistants = Array.isArray(listRes?.assistants)
        ? listRes.assistants.filter((a): a is AssistantDto => !!a && typeof a.id === 'string').map(normalizeAssistantDto)
        : [];
      setAssistants(nextAssistants);
      setGlobal((prev) => normalizeAssistantGlobal(listRes?.global, prev));
      setSandboxReady(listRes?.sandboxReady ?? { ok: false, reason: 'not_checked' });
      setSupported(Array.isArray(adaptersRes?.supported) ? adaptersRes.supported : []);
      setUnsupported(Array.isArray(adaptersRes?.unsupported) ? adaptersRes.unsupported : []);
      setSelectedId((prev) => {
        if (prev && nextAssistants.some((a) => a.id === prev)) return prev;
        if (initialAssistantId && nextAssistants.some((a) => a.id === initialAssistantId)) {
          return initialAssistantId;
        }
        return nextAssistants[0]?.id ?? '';
      });
      if (!opts?.preserveError) setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load assistants');
    }
  }, [initialAssistantId]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    api.getCapabilityProfilesSettings()
      .then((res) => {
        const rows = res.profiles ?? [];
        if (!rows.some((p) => p.id === FALLBACK_CAPABILITY_PROFILE_ID)) {
          setCapabilityProfiles([
            { id: FALLBACK_CAPABILITY_PROFILE_ID, label: 'Minimal', plugins: [], usage: false },
            ...rows,
          ]);
        } else {
          setCapabilityProfiles(rows);
        }
      })
      .catch(() => {
        setCapabilityProfiles([
          { id: FALLBACK_CAPABILITY_PROFILE_ID, label: 'Minimal', plugins: [], usage: false },
        ]);
      });
  }, []);

  useEffect(() => {
    if (initialAssistantId) setSelectedId(initialAssistantId);
  }, [initialAssistantId]);

  const selected = useMemo(
    () => assistants.find((a) => a.id === selectedId) ?? assistants[0] ?? null,
    [assistants, selectedId],
  );

  useEffect(() => {
    setNameDraft(selected?.name ?? '');
  }, [selected?.id, selected?.name]);

  useEffect(() => {
    setIdleResetDraft(selected ? String(selected.isolation.idleResetMinutes) : '');
    setCompactAtDraft(
      selected && typeof selected.isolation.compactAtTokens === 'number'
        ? String(selected.isolation.compactAtTokens)
        : '',
    );
  }, [selected?.id, selected?.isolation.idleResetMinutes, selected?.isolation.compactAtTokens]);

  useEffect(() => {
    if (!selected) {
      setUsage(null);
      return;
    }
    const ac = new AbortController();
    getAssistantUsage(selected.id, ac.signal)
      .then(setUsage)
      .catch(() => setUsage(null));
    return () => ac.abort();
  }, [selected]);

  const selectedCap = useMemo(
    () => capabilityProfiles.find((p) => p.id === (selected?.isolation.defaultProfileId ?? FALLBACK_CAPABILITY_PROFILE_ID)),
    [capabilityProfiles, selected],
  );

  const selectedAdapterLabel = supported.find((a) => a.ready)?.label
    ?? supported[0]?.label
    ?? 'isolated-capable agents';

  const reachLines = useMemo(
    () =>
      selected
        ? summariseReach(
            selected,
            { plugins: selectedCap?.plugins === '*' ? ['*'] : selectedCap?.plugins },
            selectedAdapterLabel,
          )
        : [],
    [selected, selectedCap, selectedAdapterLabel],
  );

  useEffect(() => {
    if (projects && projects.length > 0) return;
    let cancelled = false;
    api.listProjects()
      .then((rows) => {
        if (!cancelled && Array.isArray(rows)) setLoadedProjects(rows);
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [projects]);

  const effectiveProjects = projects && projects.length > 0 ? projects : loadedProjects;

  const handleGlobalChange = async (patch: Partial<PrivateAssistantsGlobal>) => {
    begin();
    try {
      const res = await saveAssistantGlobalSettings(patch);
      setGlobal((prev) => normalizeAssistantGlobal(res && res.global, prev));
      if (res?.sandboxReady) setSandboxReady(res.sandboxReady);
      onChanged?.();
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save global settings');
    } finally {
      setBusy(false);
    }
  };

  const handlePatch = async (
    patch: Parameters<typeof patchAssistant>[1],
  ): Promise<boolean> => {
    if (!selected) return false;
    begin();
    try {
      await patchAssistant(selected.id, patch);
      await load();
      onChanged?.();
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update assistant');
      return false;
    } finally {
      setBusy(false);
    }
  };

  const handleRestartSandbox = async (confirm: boolean) => {
    if (!selected || busy) return;
    const { id } = selected;
    begin();
    setRestarting(true);
    try {
      if (await stopSandbox(id, confirm) === 'needs_confirm') {
        setRestartConfirmId(id);
        await load();
        return;
      }
      await load();
      setStoppedId(id);
      onChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to restart assistant sandbox');
    } finally {
      setRestarting(false);
      setBusy(false);
    }
  };

  // List edits are replayed on the server's current copy (see assistantFresh). Busy covers the read
  // too, so a second click cannot start from the same stale list.
  const saveList = async (
    edit: (fresh: IsolationSettings) => NonNullable<Parameters<typeof patchAssistant>[1]['isolation']>,
  ): Promise<boolean> => {
    if (!selected) return false;
    begin();
    try {
      const fresh = await freshAssistant(selected.id);
      await patchAssistant(selected.id, { isolation: edit(fresh.isolation) });
      await load();
      onChanged?.();
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update assistant');
      return false;
    } finally {
      setBusy(false);
    }
  };

  const handleTogglePublic = (nextPublic: boolean) => {
    if (!selected) return;
    if (nextPublic && !selected.isolation.network.public && selected.grants.length > 0) {
      setTrifectaInput('');
      setTrifectaError(null);
      setPendingTrifecta({ kind: 'public' });
      return;
    }
    void handlePatch({ isolation: { network: { public: nextPublic } } });
  };

  const handleTogglePrivateNet = async (checked: boolean) => {
    if (!selected) return;
    let nextRules: LocalRule[] = selected.isolation.network.localRules;
    if (checked && nextRules.length === 0) {
      try {
        const res = await getAssistantNetworkSuggestions();
        if (res.suggestions.length > 0) {
          const first = res.suggestions[0];
          nextRules = [{ dest: first.dest, ports: first.ports, label: first.label }];
        }
      } catch {
        // ignore
      }
    }
    const shown = selected.isolation.network.localRules;
    await saveList((fresh) => ({
      network: {
        private: checked,
        ...(nextRules === shown ? {} : { localRules: rebase(fresh.network.localRules, shown, nextRules) }),
      },
    }));
  };

  const applyGrants = async (change: (ids: string[]) => string[], confirm?: string): Promise<boolean> => {
    if (!selected) return false;
    begin();
    try {
      const fresh = await freshAssistant(selected.id);
      await putAssistantGrants(selected.id, {
        targetProjectIds: change(fresh.grants.map((g) => g.targetProjectId)),
        ...(confirm ? { confirm } : {}),
      });
      await load();
      onChanged?.();
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to update project grant';
      if (confirm) {
        setTrifectaError(msg);
      } else {
        setError(msg);
      }
      return false;
    } finally {
      setBusy(false);
    }
  };

  const handleToggleGrant = (project: Project) => {
    if (!selected) return;
    const current = selected.grants.map((g) => g.targetProjectId);
    const alreadyGranted = current.includes(project.id);
    if (!alreadyGranted && hasWebReach(selected.isolation.network)) {
      setTrifectaInput('');
      setTrifectaError(null);
      setPendingTrifecta({ kind: 'grant', projectId: project.id, projectName: project.name });
      return;
    }
    void applyGrants((ids) => withId(ids, project.id, !alreadyGranted));
  };

  const handleConfirmTrifecta = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selected || !pendingTrifecta) return;
    const confirm = trifectaInput.trim();
    if (confirm !== ASSISTANT_TRIFECTA_CONFIRM) {
      setTrifectaError(`Type "${ASSISTANT_TRIFECTA_CONFIRM}" to confirm.`);
      return;
    }
    setTrifectaError(null);
    if (pendingTrifecta.kind !== 'grant') {
      begin();
      try {
        const network = pendingTrifecta.kind === 'public'
          ? { public: true }
          : { allowHosts: withId((await freshAssistant(selected.id)).isolation.network.allowHosts ?? [], pendingTrifecta.host, true) };
        await patchAssistant(selected.id, { isolation: { network }, confirm });
        setPendingTrifecta(null);
        setTrifectaInput('');
        await load();
        onChanged?.();
      } catch (err) {
        setTrifectaError(err instanceof Error ? err.message : 'Failed to allow web access');
      } finally {
        setBusy(false);
      }
    } else {
      const { projectId } = pendingTrifecta;
      const ok = await applyGrants((ids) => withId(ids, projectId, true), confirm);
      if (ok) {
        setPendingTrifecta(null);
        setTrifectaInput('');
      }
    }
  };

  const handleRevokeAllGrants = async () => {
    const ok = await applyGrants(() => []);
    if (ok) setShowRevokeConfirm(false);
  };

  const handleAddMask = () => {
    if (!selected) return;
    const trimmed = newMask.trim();
    if (!trimmed) return;
    if (selected.isolation.masks.includes(trimmed)) {
      setNewMask('');
      return;
    }
    setNewMask('');
    void saveList((fresh) => ({ masks: withId(fresh.masks, trimmed, true) }));
  };

  const handleRemoveMask = (mask: string) => {
    if (!selected) return;
    void saveList((fresh) => ({ masks: withId(fresh.masks, mask, false) }));
  };

  const commitIdleReset = () => {
    if (!selected) return;
    const v = parseInt(idleResetDraft, 10);
    if (Number.isNaN(v)) {
      setIdleResetDraft(String(selected.isolation.idleResetMinutes));
      return;
    }
    const clamped = Math.max(0, Math.min(ISOLATED_IDLE_RESET_MAX_MINUTES, v));
    setIdleResetDraft(String(clamped));
    if (clamped !== selected.isolation.idleResetMinutes) {
      void handlePatch({ isolation: { idleResetMinutes: clamped } });
    }
  };

  const commitCompactAt = () => {
    if (!selected) return;
    const trimmed = compactAtDraft.trim();
    if (!trimmed) {
      if (selected.isolation.compactAtTokens !== undefined) {
        void handlePatch({
          isolation: {
            // Send null so server strips compactAtTokens back to default.
            compactAtTokens: null as unknown as number | undefined,
          },
        });
      }
      return;
    }
    const v = parseInt(trimmed, 10);
    if (Number.isNaN(v)) {
      setCompactAtDraft(
        typeof selected.isolation.compactAtTokens === 'number'
          ? String(selected.isolation.compactAtTokens)
          : '',
      );
      return;
    }
    const clamped = Math.max(1_000, Math.min(2_000_000, v));
    setCompactAtDraft(String(clamped));
    if (clamped !== selected.isolation.compactAtTokens) {
      void handlePatch({
        isolation: {
          compactAtTokens: clamped,
        },
      });
    }
  };

  const handleArchive = async (wipe: boolean) => {
    if (!selected) return;
    begin();
    try {
      await archiveAssistant(selected.id, wipe ? { wipe: true } : {});
      setShowArchiveModal(false);
      await load();
      onChanged?.();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to archive assistant';
      setError(
        msg.includes('archive_failed')
          ? 'Folder wipe failed; assistant was left archived.'
          : msg,
      );
      setShowArchiveModal(false);
      await load({ preserveError: true });
    } finally {
      setBusy(false);
    }
  };

  const handleUnarchive = async () => {
    if (!selected) return;
    begin();
    try {
      await unarchiveAssistant(selected.id);
      await load();
      onChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to unarchive assistant');
    } finally {
      setBusy(false);
    }
  };

  const executeDelete = async (force: boolean) => {
    if (!selected) return;
    begin();
    try {
      await deleteAssistant(selected.id, { force });
      setConfirmDelete(false);
      setConfirmForceDelete(false);
      setSelectedId('');
      await load();
      onChanged?.();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to delete assistant';
      if (!force && msg.includes('helpers_running')) {
        setConfirmDelete(false);
        setConfirmForceDelete(true);
      } else {
        setError(
          msg.includes('archive_failed')
            ? 'Archive failed; assistant was left archived.'
            : msg,
        );
        setConfirmDelete(false);
        setConfirmForceDelete(false);
        await load({ preserveError: true });
      }
    } finally {
      setBusy(false);
    }
  };

  const globalKillBanner = global.killSwitch ? (
    <div
      className="modal-field-error"
      role="alert"
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 8,
        flexWrap: 'wrap',
        padding: '8px 10px',
        border: '1px solid rgba(248, 113, 113, 0.35)',
        borderRadius: 8,
        background: 'rgba(248, 113, 113, 0.14)',
        margin: 0,
      }}
    >
      <span>Global kill switch is on: all Assistants are halted.</span>
      <button
        type="button"
        className="modal-btn"
        disabled={busy}
        onClick={() => {
          void handleGlobalChange({ killSwitch: false });
        }}
      >
        Turn off
      </button>
    </div>
  ) : null;

  const globalZone = (
    <>
      <div className="settings-section-title">All Assistants</div>
      <div className="settings-card" id="pa-global-controls">
        <div className="settings-card-header">
          <div className="settings-card-title-group">
            <span className="settings-card-title">Global Controls</span>
          </div>
        </div>
        <div className="settings-card-body" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div className="settings-row">
            <div className="settings-row-label">
              <strong>Global kill switch</strong>
              <div className="settings-row-desc">
                Stops every Assistant&apos;s sessions and blocks new launches until turned off.
              </div>
            </div>
            <button
              type="button"
              role="switch"
              aria-label="Global kill switch"
              aria-checked={global.killSwitch}
              disabled={busy}
              className={`toggle-switch${global.killSwitch ? ' on' : ''}`}
              onClick={() => {
                if (!global.killSwitch) {
                  setShowGlobalKillConfirm(true);
                } else {
                  void handleGlobalChange({ killSwitch: false });
                }
              }}
            >
              <span className="toggle-knob" />
            </button>
          </div>

          <div className="settings-row">
            <div className="settings-row-label">
              <strong>Allow bypass-only adapters</strong>
              <div className="settings-row-desc">
                Permit bypass-only isolated adapters (such as Pi) inside the Assistant sandbox even when safe mode is enabled.
              </div>
            </div>
            <button
              type="button"
              role="switch"
              aria-label="Allow bypass-only adapters"
              aria-checked={global.allowBypassOnly}
              disabled={busy}
              className={`toggle-switch${global.allowBypassOnly ? ' on' : ''}`}
              onClick={() => {
                void handleGlobalChange({ allowBypassOnly: !global.allowBypassOnly });
              }}
            >
              <span className="toggle-knob" />
            </button>
          </div>
        </div>
      </div>
    </>
  );

  const globalModals = (
    <>
      {showGlobalKillConfirm && (
        <ConfirmDialog
          title="Enable global kill switch?"
          body="Stops every Assistant's live and parked sessions and blocks new launches."
          confirmLabel="Enable global kill switch"
          danger
          onConfirm={() => {
            setShowGlobalKillConfirm(false);
            void handleGlobalChange({ killSwitch: true });
          }}
          onCancel={() => setShowGlobalKillConfirm(false)}
        />
      )}
      {selected && restartConfirmId === selected.id && (
        <ConfirmDialog
          title={`Stop ${selected.name}'s current sandbox?`}
          body="This stops the Assistant's live turn. Any in-progress work in the sandbox will end, and the next message will start a fresh sandbox. This does not save or apply unsaved network-rule edits."
          confirmLabel="Stop current sandbox"
          danger
          busy={busy}
          onConfirm={() => {
            setRestartConfirmId(null);
            void handleRestartSandbox(true);
          }}
          onCancel={() => setRestartConfirmId(null)}
        />
      )}
    </>
  );

  if (!selected) {
    return (
      <div className="settings-section super-agent-settings private-assistant-settings">
        <div className="settings-section-title">Assistant</div>
        {error && <p className="field-error">{error}</p>}
        {globalKillBanner}
        <div className="settings-card">
          <div className="settings-card-body">
            <p className="modal-hint" style={{ margin: 0 }}>
              No Assistants yet. Use the + button in the Assistants sidebar group to create one.
            </p>
          </div>
        </div>
        {globalZone}
        {globalModals}
      </div>
    );
  }

  const statusPill = assistantStatusPill(selected, global.killSwitch, sandboxReady.ok);
  const grantedIds = new Set(selected.grants.map((g) => g.targetProjectId));
  const masks = selected.isolation.masks;

  return (
    <div className="settings-section super-agent-settings private-assistant-settings">
      <div className="settings-section-title">Assistant</div>
      {error && <p className="field-error">{error}</p>}
      {globalKillBanner}

      {/* Card 1: Header (Switcher, status, Enable, Display Name, Capability profile) */}
      <div className="settings-card">
        <div className="settings-card-header">
          <div className="settings-card-title-group">
            {assistants.length > 1 ? (
              <SelectDropdown
                searchable
                placement="bottom"
                value={selected.id}
                onChange={(val) => setSelectedId(val)}
                options={assistants.map((a) => ({
                  value: a.id,
                  label: a.name,
                  badge: a.archived ? 'Archived' : (!a.enabled ? 'Disabled' : undefined),
                }))}
              />
            ) : (
              <span className="settings-card-title">{selected.name}</span>
            )}
            <span className={`super-agent-badge super-agent-badge--${statusPill.tone}`}>
              {statusPill.label}
            </span>
          </div>
          <div className="super-agent-enable-control">
            <span className="modal-label">Enable</span>
            <button
              type="button"
              role="switch"
              aria-label="Enable Assistant"
              aria-checked={selected.enabled}
              disabled={busy || selected.archived || (!sandboxReady.ok && !selected.enabled)}
              className={`toggle-switch${selected.enabled ? ' on' : ''}`}
              onClick={() => {
                void handlePatch({
                  isolation: {
                    enabled: !selected.enabled,
                  },
                });
              }}
            >
              <span className="toggle-knob" />
            </button>
          </div>
        </div>
        <div className="settings-card-body" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          {!sandboxReady.ok && (
            <p className="modal-hint" style={{ margin: 0 }}>
              Disabled: {sandboxReady.reason ?? 'sandbox unavailable'}
            </p>
          )}

          <div className="settings-grid-2">
            <div className="modal-field">
              <label className="modal-label" htmlFor="pa-name">Display name</label>
              <input
                id="pa-name"
                type="text"
                className="modal-input"
                maxLength={60}
                value={nameDraft}
                disabled={busy}
                onChange={(e) => setNameDraft(e.target.value)}
                onBlur={() => {
                  const trimmed = nameDraft.trim();
                  if (trimmed && trimmed !== selected.name) {
                    void handlePatch({ name: trimmed });
                  } else {
                    setNameDraft(selected.name);
                  }
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') e.currentTarget.blur();
                }}
              />
            </div>

            <div className="modal-field">
              <span className="modal-label">Capability profile</span>
              <SelectDropdown
                placement="bottom"
                value={selected.isolation.defaultProfileId ?? FALLBACK_CAPABILITY_PROFILE_ID}
                disabled={busy}
                onChange={(val) => {
                  void handlePatch({
                    isolation: {
                      defaultProfileId: val || FALLBACK_CAPABILITY_PROFILE_ID,
                    },
                  });
                }}
                options={capabilityProfiles.map((p) => ({
                  value: p.id,
                  label: p.label,
                }))}
              />
            </div>
          </div>

          <div className="modal-hint" style={{ margin: 0 }}>
            Model is chosen per turn in the composer. Switching models within the idle window carries context via summary; after idle reset the turn starts fresh.
          </div>

          {reachLines.length > 0 && (
            <ul style={{ margin: 0, paddingLeft: 18, fontSize: 12, color: 'var(--text-2)', display: 'flex', flexDirection: 'column', gap: 3 }}>
              {reachLines.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          )}

          {(supported.length > 0 || unsupported.length > 0) && (
            <ul style={{ margin: 0, paddingLeft: 0, listStyle: 'none', fontSize: 12, color: 'var(--text-3)', display: 'flex', flexDirection: 'column', gap: 2 }}>
              {supported.map((a) => (
                <li key={a.agentType} style={a.ready ? undefined : { opacity: 0.6 }}>
                  {a.label}{!a.ready && a.reason ? ` (${a.reason})` : ''}
                  {a.agentType === 'pi' && !global.allowBypassOnly ? ' (bypass-only disabled)' : ''}
                </li>
              ))}
              {unsupported.map((a) => (
                <li key={a.agentType}>{a.agentType}: {a.reason}</li>
              ))}
            </ul>
          )}
        </div>
      </div>

      {/* Card 2: Reach (Network) */}
      <div className="settings-card">
        <div className="settings-card-header">
          <div className="settings-card-title-group">
            <span className="settings-card-title">Reach</span>
          </div>
        </div>
        <div className="settings-card-body" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div className="settings-row">
            <div className="settings-row-label">
              <strong>Public internet</strong>
              <div className="settings-row-desc">
                Allow outbound HTTP/HTTPS on ports 80 and 443. Model APIs are always allowed.
              </div>
            </div>
            <button
              type="button"
              role="switch"
              aria-label="Public internet"
              aria-checked={selected.isolation.network.public}
              disabled={busy}
              className={`toggle-switch${selected.isolation.network.public ? ' on' : ''}`}
              onClick={() => handleTogglePublic(!selected.isolation.network.public)}
            >
              <span className="toggle-knob" />
            </button>
          </div>

          <AllowedSitesEditor
            key={selected.id}
            sites={selected.isolation.network.allowHosts ?? []}
            disabled={busy}
            onChange={async (next) => {
              const shown = selected.isolation.network.allowHosts ?? [];
              const added = next.filter((h) => !shown.includes(h));
              if (added.length > 0 && selected.grants.length > 0) {
                setTrifectaInput('');
                setTrifectaError(null);
                setPendingTrifecta({ kind: 'site', host: added[0]! });
                return true;
              }
              return saveList((fresh) => ({ network: { allowHosts: rebase(fresh.network.allowHosts ?? [], shown, next) } }));
            }}
          />

          <div className="settings-row">
            <div className="settings-row-label">
              <strong>Local network</strong>
              <div className="settings-row-desc">
                Allow HTTP(S) to explicit LAN rules below. Loopback, metadata, and this hub are always blocked.
              </div>
            </div>
            <button
              type="button"
              role="switch"
              aria-label="Local network"
              aria-checked={selected.isolation.network.private}
              disabled={busy}
              className={`toggle-switch${selected.isolation.network.private ? ' on' : ''}`}
              onClick={() => void handleTogglePrivateNet(!selected.isolation.network.private)}
            >
              <span className="toggle-knob" />
            </button>
          </div>

          {selected.isolation.network.private && (
            <LocalRulesEditor
              key={selected.id}
              onTest={(target) => testAssistantNetwork(selected.id, target)}
              rules={selected.isolation.network.localRules}
              disabled={busy}
              onChange={(localRules) => {
                const shown = selected.isolation.network.localRules;
                void saveList((fresh) => ({ network: { localRules: rebase(fresh.network.localRules, shown, localRules) } }));
              }}
            />
          )}

          <div className="settings-row">
            <div className="settings-row-label">
              <strong>Stop current sandbox</strong>
              <div className="settings-row-desc">
                Stop the current sandbox. The next message starts a fresh one. Saving network settings already stops the current sandbox automatically; this is for an explicit manual stop.
              </div>
            </div>
            <button
              type="button"
              className="modal-btn"
              disabled={
                busy
                || selected.archived
                || !selected.enabled
                || global.killSwitch
                || selected.status === 'killed'
                || selected.status === 'killed_global'
                || selected.status === 'sandbox_unavailable'
                || !sandboxReady.ok
              }
              onClick={() => {
                if (selected.status === 'running') setRestartConfirmId(selected.id);
                else void handleRestartSandbox(false);
              }}
            >
              {restarting ? 'Stopping sandbox…' : 'Stop sandbox'}
            </button>
          </div>
          {stoppedId === selected.id && (
            <p role="status" className="modal-hint" style={{ margin: 0 }}>
              Sandbox stopped. The next message will start a fresh sandbox.
            </p>
          )}
        </div>
      </div>

      {/* Card 3: Access (Project grants table + Masks) */}
      <div className="settings-card">
        <div className="settings-card-header">
          <div className="settings-card-title-group">
            <span className="settings-card-title">Access</span>
          </div>
          <button
            type="button"
            className="modal-btn danger"
            disabled={busy || selected.grants.length === 0}
            onClick={() => setShowRevokeConfirm(true)}
          >
            Revoke all grants
          </button>
        </div>
        <div className="settings-card-body">
          {assistantRows(effectiveProjects, grantedIds).length === 0 ? (
            <div className="modal-hint">No hub projects available to grant.</div>
          ) : (
            <div className="exposure-table-scroll">
              <ProjectAccessTable
                rows={assistantRows(effectiveProjects, grantedIds)}
                busy={busy}
                onChange={(id) => {
                  const project = effectiveProjects.find((p) => p.id === id);
                  if (project) handleToggleGrant(project);
                }}
              />
            </div>
          )}

          <div className="super-agent-masks-block">
            <div className="modal-label">Hidden files (masks)</div>
            <div className="modal-hint">
              Always masked: {SUPER_ALWAYS_MASKS.join(', ')} (plus defaults: {DEFAULT_SUPER_MASKS.join(', ')})
            </div>
            {masks.length > 0 && (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                {masks.map((m, idx) => (
                  <div
                    key={`${m}-${idx}`}
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 6,
                      padding: '4px 8px',
                      borderRadius: 6,
                      border: '1px solid var(--border)',
                      background: 'var(--surface-2)',
                    }}
                  >
                    <code style={{ fontSize: 12 }}>{m}</code>
                    <button
                      type="button"
                      className="modal-btn"
                      style={{ padding: '2px 6px', fontSize: 11 }}
                      disabled={busy}
                      onClick={() => handleRemoveMask(m)}
                    >
                      Remove
                    </button>
                  </div>
                ))}
              </div>
            )}
            <div className="rh-add">
              <input
                type="text"
                className="modal-input"
                placeholder="Add mask glob (e.g. *.pem, secrets/**)"
                value={newMask}
                disabled={busy}
                onChange={(e) => setNewMask(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    handleAddMask();
                  }
                }}
              />
              <button
                type="button"
                className="modal-btn"
                disabled={busy || !newMask.trim()}
                onClick={handleAddMask}
              >
                Add
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* Card 4: Timing */}
      <div className="settings-card">
        <div className="settings-card-header">
          <div className="settings-card-title-group">
            <span className="settings-card-title">Timing</span>
          </div>
        </div>
        <div className="settings-card-body">
          <div className="settings-grid-2">
            <div className="modal-field">
              <label className="modal-label" htmlFor="pa-timing-idle-reset">
                Idle reset (minutes, 0 = always fresh)
              </label>
              <input
                id="pa-timing-idle-reset"
                type="number"
                className="modal-input"
                min={0}
                max={ISOLATED_IDLE_RESET_MAX_MINUTES}
                disabled={busy}
                value={idleResetDraft}
                onChange={(e) => setIdleResetDraft(e.target.value)}
                onBlur={commitIdleReset}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') e.currentTarget.blur();
                }}
              />
            </div>

            <div className="modal-field">
              <label className="modal-label" htmlFor="pa-timing-compact-tokens">
                Compaction threshold (tokens, blank = default)
              </label>
              <input
                id="pa-timing-compact-tokens"
                type="number"
                className="modal-input"
                min={1000}
                max={2000000}
                placeholder={String(SUPER_COMPACT_AT_TOKENS)}
                disabled={busy}
                value={compactAtDraft}
                onChange={(e) => setCompactAtDraft(e.target.value)}
                onBlur={commitCompactAt}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') e.currentTarget.blur();
                }}
              />
            </div>
          </div>
        </div>
      </div>

      {/* Card 5: Lifecycle */}
      <div className="settings-card">
        <div className="settings-card-header">
          <div className="settings-card-title-group">
            <span className="settings-card-title">Lifecycle</span>
          </div>
        </div>
        <div className="settings-card-body" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {usage && (
            <div style={{ fontSize: 12, color: 'var(--text-2)' }}>
              Workspace: {usage.files} files ({(usage.bytes / (1024 * 1024)).toFixed(1)} MB)
            </div>
          )}
          <div className="modal-hint" style={{ margin: 0 }}>
            Deleting archives the inbox conversation to data/archive/ and permanently removes the folder, grants, and memories.
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            {selected.archived ? (
              <button
                type="button"
                className="modal-btn"
                disabled={busy}
                onClick={() => void handleUnarchive()}
              >
                Unarchive
              </button>
            ) : (
              <button
                type="button"
                className="modal-btn"
                disabled={busy}
                onClick={() => setShowArchiveModal(true)}
              >
                Archive…
              </button>
            )}
            <button
              type="button"
              className="modal-btn danger"
              disabled={busy}
              onClick={() => setConfirmDelete(true)}
            >
              Delete permanently
            </button>
          </div>
        </div>
      </div>

      {globalZone}
      {globalModals}

      {/* Super-style typed confirm dialog for Public internet + project grants */}
      {pendingTrifecta && (
        <Modal
          title="Allow web access with readable projects?"
          onClose={() => {
            if (!busy) {
              setPendingTrifecta(null);
              setTrifectaError(null);
            }
          }}
        >
          <form
            onSubmit={(e) => {
              void handleConfirmTrifecta(e);
            }}
            style={{ display: 'flex', flexDirection: 'column', gap: 12 }}
          >
            <p style={{ margin: 0, fontSize: 14, color: 'var(--text-2)' }}>
              {pendingTrifecta.kind === 'site'
                ? `Allowing ${pendingTrifecta.host} while ${selected.name} has readable projects lets a prompt-injected session send project files there.`
                : pendingTrifecta.kind === 'public'
                ? `Enabling Public internet while ${selected.name} has ${selected.grants.length} readable project${selected.grants.length === 1 ? '' : 's'} lets a prompt-injected session exfiltrate project files over HTTP/HTTPS.`
                : `Granting read access to ${pendingTrifecta.projectName} while this Assistant can reach the web lets a prompt-injected session exfiltrate project files over HTTP/HTTPS.`}
            </p>
            <p style={{ margin: 0, fontSize: 14, color: 'var(--text-2)' }}>
              Type <code>{ASSISTANT_TRIFECTA_CONFIRM}</code> to confirm.
            </p>
            <input
              type="text"
              className="modal-input"
              placeholder={ASSISTANT_TRIFECTA_CONFIRM}
              value={trifectaInput}
              onChange={(e) => setTrifectaInput(e.target.value)}
              autoFocus
            />
            {trifectaError && <p className="field-error" style={{ margin: 0 }}>{trifectaError}</p>}
            <div className="modal-footer">
              <button
                type="button"
                className="modal-btn"
                disabled={busy}
                onClick={() => {
                  setPendingTrifecta(null);
                  setTrifectaError(null);
                }}
              >
                Cancel
              </button>
              <button
                type="submit"
                className="modal-btn danger"
                disabled={busy || trifectaInput.trim() !== ASSISTANT_TRIFECTA_CONFIRM}
              >
                {busy ? 'Saving…' : 'Confirm'}
              </button>
            </div>
          </form>
        </Modal>
      )}

      {showRevokeConfirm && (
        <ConfirmDialog
          title={`Revoke all grants for ${selected.name}?`}
          body="This will remove read-only project access from all projects for this Assistant."
          confirmLabel={busy ? 'Revoking…' : 'Revoke all'}
          danger
          busy={busy}
          onConfirm={() => {
            void handleRevokeAllGrants();
          }}
          onCancel={() => setShowRevokeConfirm(false)}
        />
      )}

      {showArchiveModal && (
        <Modal title={`Archive ${selected.name}?`} onClose={() => setShowArchiveModal(false)}>
          <div className="pa-modal-form">
            <p className="pa-modal-text">
              Also wipe its folder
              {usage ? ` (${usage.files} files, ${(usage.bytes / (1024 * 1024)).toFixed(1)} MB)` : ''}{' '}
              and its memories?
            </p>
            <p className="modal-hint" style={{ margin: 0 }}>
              Wiping is irreversible. If wiping fails, the assistant is left archived.
            </p>
            <div className="modal-footer">
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleArchive(true)}
                className="modal-btn danger"
              >
                Wipe files and memories
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleArchive(false)}
                className="modal-btn primary"
              >
                Keep
              </button>
            </div>
          </div>
        </Modal>
      )}

      {confirmDelete && (
        <ConfirmDialog
          title={`Delete ${selected.name}?`}
          danger
          busy={busy}
          confirmLabel={busy ? 'Deleting…' : 'Delete permanently'}
          onConfirm={() => void executeDelete(false)}
          onCancel={() => setConfirmDelete(false)}
          body={`Delete ${selected.name}? Its conversation is archived to data/archive/. Its folder${usage ? ` (${usage.files} files, ${(usage.bytes / (1024 * 1024)).toFixed(1)} MB)` : ''}, grants, and memories are permanently removed.`}
        />
      )}

      {confirmForceDelete && (
        <ConfirmDialog
          title={`${selected.name} has running helpers`}
          danger
          busy={busy}
          confirmLabel={busy ? 'Deleting…' : 'Delete anyway'}
          onConfirm={() => void executeDelete(true)}
          onCancel={() => setConfirmForceDelete(false)}
          body={`${selected.name} still has running helper sessions. Stop them and delete anyway?`}
        />
      )}
    </div>
  );
}
