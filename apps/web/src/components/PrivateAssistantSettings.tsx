import { useState, useEffect, useMemo, useCallback } from 'react';
import {
  ASSISTANT_TRIFECTA_CONFIRM,
  FALLBACK_CAPABILITY_PROFILE_ID,
  type AssistantDto,
  type CapabilityProfile,
  type LocalRule,
  type PrivateAssistantsGlobal,
  type Project,
} from '@tierwyn/shared';
import {
  api,
  archiveAssistant,
  deleteAssistant,
  getAssistantAdapters,
  getAssistantNetworkSuggestions,
  getAssistants,
  getAssistantUsage,
  patchAssistant,
  putAssistantGrants,
  saveAssistantGlobalSettings,
  unarchiveAssistant,
  type AssistantAdapterSupported,
  type AssistantAdapterUnsupported,
  type AssistantUsage,
} from '../api.js';
import { summariseReach } from '../assistantSummary.js';
import { grantableProjects } from '../isolatedChat.js';
import { LocalRulesEditor } from './LocalRulesEditor.js';
import { ConfirmDialog } from './ConfirmDialog.js';

export interface PrivateAssistantSettingsProps {
  assistantId?: string | null;
  projects: Project[];
  onChanged?: () => void;
}

const DEFAULT_GLOBAL: PrivateAssistantsGlobal = {
  killSwitch: false,
  allowBypassOnly: true,
};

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
      },
      masks: Array.isArray(iso?.masks) ? iso.masks : [],
      enabled: typeof iso?.enabled === 'boolean' ? iso.enabled : true,
      idleResetMinutes: typeof iso?.idleResetMinutes === 'number' ? iso.idleResetMinutes : 60,
    },
    grants: Array.isArray(raw.grants) ? raw.grants : [],
    conversationCount: typeof raw.conversationCount === 'number' ? raw.conversationCount : 0,
    status: raw.status ?? 'ready',
  };
}

export function PrivateAssistantSettings({
  assistantId: initialAssistantId,
  projects,
  onChanged,
}: PrivateAssistantSettingsProps) {
  const [assistants, setAssistants] = useState<AssistantDto[]>([]);
  const [global, setGlobal] = useState<PrivateAssistantsGlobal>(DEFAULT_GLOBAL);
  const [supported, setSupported] = useState<AssistantAdapterSupported[]>([]);
  const [unsupported, setUnsupported] = useState<AssistantAdapterUnsupported[]>([]);
  const [capabilityProfiles, setCapabilityProfiles] = useState<CapabilityProfile[]>([]);
  const [selectedId, setSelectedId] = useState<string>(initialAssistantId ?? '');
  const [usage, setUsage] = useState<AssistantUsage | null>(null);
  const [trifectaConfirm, setTrifectaConfirm] = useState('');
  const [newMask, setNewMask] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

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

  const readableProjects = useMemo(() => grantableProjects(projects), [projects]);
  const showTrifectaConfirm = !!selected && (selected.grants.length > 0 || selected.isolation.network.public);

  const handleGlobalChange = async (patch: Partial<PrivateAssistantsGlobal>) => {
    setBusy(true);
    setError(null);
    try {
      const res = await saveAssistantGlobalSettings(patch);
      setGlobal((prev) => normalizeAssistantGlobal(res && res.global, prev));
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
  ) => {
    if (!selected) return;
    setBusy(true);
    setError(null);
    try {
      await patchAssistant(selected.id, {
        ...patch,
        ...(trifectaConfirm.trim() ? { confirm: trifectaConfirm.trim() } : {}),
      });
      await load();
      onChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update assistant');
    } finally {
      setBusy(false);
    }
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
    await handlePatch({
      isolation: {
        ...selected.isolation,
        network: {
          ...selected.isolation.network,
          private: checked,
          localRules: nextRules,
        },
      },
    });
  };

  const handleToggleGrant = async (projectId: string) => {
    if (!selected) return;
    const current = selected.grants.map((g) => g.targetProjectId);
    const targetProjectIds = current.includes(projectId)
      ? current.filter((id) => id !== projectId)
      : [...current, projectId];
    setBusy(true);
    setError(null);
    try {
      await putAssistantGrants(selected.id, {
        targetProjectIds,
        ...(trifectaConfirm.trim() ? { confirm: trifectaConfirm.trim() } : {}),
      });
      await load();
      onChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update project grant');
    } finally {
      setBusy(false);
    }
  };

  const handleAddMask = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selected) return;
    const m = newMask.trim();
    if (!m) return;
    setNewMask('');
    await handlePatch({
      isolation: {
        ...selected.isolation,
        masks: Array.from(new Set([...selected.isolation.masks, m])),
      },
    });
  };

  const handleRemoveMask = async (mask: string) => {
    if (!selected) return;
    await handlePatch({
      isolation: {
        ...selected.isolation,
        masks: selected.isolation.masks.filter((x) => x !== mask),
      },
    });
  };

  const handleArchiveToggle = async () => {
    if (!selected) return;
    setBusy(true);
    setError(null);
    try {
      if (selected.archived) {
        await unarchiveAssistant(selected.id);
      } else {
        await archiveAssistant(selected.id);
      }
      await load();
      onChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update archive state');
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async () => {
    if (!selected) return;
    setBusy(true);
    setError(null);
    try {
      await deleteAssistant(selected.id);
      setConfirmDelete(false);
      setSelectedId('');
      await load();
      onChanged?.();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to delete assistant';
      setError(
        msg.includes('helpers_running')
          ? 'Helpers are still running. Stop them, or retry.'
          : msg.includes('archive_failed')
            ? 'Folder wipe failed; assistant was left archived.'
            : msg,
      );
      setConfirmDelete(false);
      await load({ preserveError: true });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="settings-section" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      {error && (
        <div
          role="alert"
          style={{
            fontSize: 12,
            color: 'var(--error, #f87171)',
            background: 'rgba(239, 68, 68, 0.1)',
            border: '1px solid rgba(239, 68, 68, 0.35)',
            borderRadius: 8,
            padding: '8px 12px',
          }}
        >
          {error}
        </div>
      )}

      {assistants.length === 0 ? (
        <div className="settings-card">
          <div className="settings-card-body">
            <div className="modal-hint" style={{ margin: 0 }}>
              No Private Assistants yet. Create one from the sidebar.
            </div>
          </div>
        </div>
      ) : (
        <>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <label className="modal-label" style={{ margin: 0 }}>Assistant:</label>
            <select
              value={selected?.id ?? ''}
              onChange={(e) => setSelectedId(e.target.value)}
              className="modal-input"
              style={{ width: 'auto', minWidth: 200 }}
            >
              {assistants.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name} {a.archived ? '(Archived)' : ''}
                </option>
              ))}
            </select>
          </div>

          {selected && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
              <div className="settings-card">
                <div className="settings-card-header">
                  <span className="settings-card-title">Summary & Profile</span>
                </div>
                <div className="settings-card-body" style={{ marginTop: 10 }}>
                  <ul style={{ margin: 0, paddingLeft: 18, fontSize: 12, color: 'var(--text-1)', display: 'flex', flexDirection: 'column', gap: 4 }}>
                    {reachLines.map((line) => (
                      <li key={line}>{line}</li>
                    ))}
                  </ul>
                  <div>
                    <label className="modal-label" style={{ display: 'block', marginBottom: 4 }}>
                      Capability profile
                    </label>
                    <select
                      value={selected.isolation.defaultProfileId ?? FALLBACK_CAPABILITY_PROFILE_ID}
                      disabled={busy}
                      onChange={(e) =>
                        void handlePatch({
                          isolation: {
                            ...selected.isolation,
                            defaultProfileId: e.target.value || FALLBACK_CAPABILITY_PROFILE_ID,
                          },
                        })
                      }
                      className="modal-input"
                    >
                      {capabilityProfiles.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.label}
                        </option>
                      ))}
                    </select>
                  </div>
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
                </div>
              </div>

              <div className="settings-card">
                <div className="settings-card-header">
                  <span className="settings-card-title">Network</span>
                </div>
                <div className="settings-card-body" style={{ marginTop: 10 }}>
                  <label className="toggle-setting-label" style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={selected.isolation.network.public}
                      disabled={busy}
                      onChange={(e) =>
                        void handlePatch({
                          isolation: {
                            ...selected.isolation,
                            network: {
                              ...selected.isolation.network,
                              public: e.target.checked,
                            },
                          },
                        })
                      }
                    />
                    <span>Public internet (ports 80/443)</span>
                  </label>

                  <label className="toggle-setting-label" style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={selected.isolation.network.private}
                      disabled={busy}
                      onChange={(e) => void handleTogglePrivateNet(e.target.checked)}
                    />
                    <span>Local network</span>
                  </label>

                  {selected.isolation.network.private && (
                    <LocalRulesEditor
                      assistantId={selected.id}
                      rules={selected.isolation.network.localRules}
                      disabled={busy}
                      onChange={(localRules) =>
                        void handlePatch({
                          isolation: {
                            ...selected.isolation,
                            network: {
                              ...selected.isolation.network,
                              localRules,
                            },
                          },
                        })
                      }
                    />
                  )}
                </div>
              </div>

              <div className="settings-card">
                <div className="settings-card-header">
                  <span className="settings-card-title">Readable projects (read-only)</span>
                </div>
                <div className="settings-card-body" style={{ marginTop: 10 }}>
                  {showTrifectaConfirm && (
                    <div style={{ fontSize: 12, color: '#fcd34d', display: 'flex', flexDirection: 'column', gap: 6 }}>
                      <div>
                        Public internet + readable projects requires typing{' '}
                        <code>{ASSISTANT_TRIFECTA_CONFIRM}</code>:
                      </div>
                      <input
                        type="text"
                        value={trifectaConfirm}
                        onChange={(e) => setTrifectaConfirm(e.target.value)}
                        placeholder={ASSISTANT_TRIFECTA_CONFIRM}
                        className="modal-input"
                      />
                    </div>
                  )}
                  <div style={{ maxHeight: 140, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 6 }}>
                    {readableProjects.map((p) => {
                      const granted = selected.grants.some((g) => g.targetProjectId === p.id);
                      return (
                        <label key={p.id} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, cursor: 'pointer' }}>
                          <input
                            type="checkbox"
                            checked={granted}
                            disabled={busy}
                            onChange={() => void handleToggleGrant(p.id)}
                          />
                          <span>{p.name}</span>
                        </label>
                      );
                    })}
                  </div>
                </div>
              </div>

              <div className="settings-card">
                <div className="settings-card-header">
                  <span className="settings-card-title">Masks</span>
                </div>
                <div className="settings-card-body" style={{ marginTop: 10 }}>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                    {selected.isolation.masks.map((m) => (
                      <span
                        key={m}
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 6,
                          padding: '2px 8px',
                          borderRadius: 6,
                          background: 'var(--bg-2, rgba(255,255,255,0.05))',
                          border: '1px solid var(--border)',
                          fontSize: 12,
                        }}
                      >
                        <span>{m}</span>
                        <button
                          type="button"
                          onClick={() => void handleRemoveMask(m)}
                          style={{ background: 'none', border: 'none', color: 'var(--text-3)', cursor: 'pointer', padding: 0 }}
                        >
                          ×
                        </button>
                      </span>
                    ))}
                  </div>
                  <form onSubmit={handleAddMask} style={{ display: 'flex', gap: 8 }}>
                    <input
                      type="text"
                      value={newMask}
                      onChange={(e) => setNewMask(e.target.value)}
                      placeholder="e.g. .env, secrets/**"
                      className="modal-input"
                      style={{ flex: 1 }}
                    />
                    <button
                      type="submit"
                      disabled={busy || !newMask.trim()}
                      className="modal-btn"
                    >
                      Add
                    </button>
                  </form>
                </div>
              </div>

              <div className="settings-card">
                <div className="settings-card-header">
                  <span className="settings-card-title">Folder & Lifecycle</span>
                </div>
                <div className="settings-card-body" style={{ marginTop: 10 }}>
                  {usage && (
                    <div style={{ fontSize: 12, color: 'var(--text-2)' }}>
                      {usage.files} files ({(usage.bytes / (1024 * 1024)).toFixed(1)} MB)
                    </div>
                  )}
                  <div className="modal-hint" style={{ margin: 0 }}>
                    Delete is irreversible. On archive_failed, the assistant is left archived.
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, paddingTop: 4 }}>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleArchiveToggle()}
                      className="modal-btn"
                    >
                      {selected.archived ? 'Unarchive' : 'Archive'}
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => setConfirmDelete(true)}
                      className="modal-btn danger"
                    >
                      Delete permanently
                    </button>
                  </div>
                </div>
              </div>
            </div>
          )}
        </>
      )}

      <div className="settings-card">
        <div className="settings-card-header">
          <span className="settings-card-title">Global Private Assistants Settings</span>
        </div>
        <div className="settings-card-body" style={{ marginTop: 10 }}>
          <label className="toggle-setting-label" style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={global.killSwitch}
              disabled={busy}
              onChange={(e) => void handleGlobalChange({ killSwitch: e.target.checked })}
            />
            <span>Kill switch (block all Private Assistant launches)</span>
          </label>
          <label className="toggle-setting-label" style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={global.allowBypassOnly}
              disabled={busy}
              onChange={(e) => void handleGlobalChange({ allowBypassOnly: e.target.checked })}
            />
            <span>Allow bypass-only adapters</span>
          </label>
        </div>
      </div>

      {confirmDelete && selected && (
        <ConfirmDialog
          title={`Delete ${selected.name}?`}
          danger
          busy={busy}
          confirmLabel="Delete permanently"
          onConfirm={() => void handleDelete()}
          onCancel={() => setConfirmDelete(false)}
          body="This removes the assistant, its conversations, folder, and memories. Helpers must be stopped first."
        />
      )}
    </div>
  );
}
