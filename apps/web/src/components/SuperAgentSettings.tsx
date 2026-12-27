import { useCallback, useEffect, useState } from 'react';
import {
  DEFAULT_SUPER_MASKS,
  RULES_MAX_BYTES,
  SUPER_ADAPTERS,
  SUPER_ALWAYS_MASKS,
  SUPER_GLOBAL_DEFAULTS,
  SUPER_OTHER_AGENTS_CONFIRM,
  type AgentProfile,
  type SuperAgentDto,
  type SuperAgentListItem,
  type SuperExposureRow,
  type SuperGlobalSettings,
  type SuperSettings,
  type SuperLevel,
} from '@tierwyn/shared';
import {
  api,
  deleteSuperGrant,
  getSuperExposure,
  listSuperAgents,
  patchSuperAgent,
  putSuperGrant,
  revokeAllSuperGrants,
  setSuperGlobal,
} from '../api.js';
import { exposureBadge, hasZeroGrantedProjects, sortExposureRows } from '../superExposure.js';
import { coordinatorRow, needsDelegateConfirm } from '../projectAccess.js';
import { DelegateConfirm, ProjectAccessTable } from './ProjectAccessTable.js';
import { SelectDropdown } from './SelectDropdown.js';
import { profilesForSuperProject, superConfirmMatches, superUnlockList } from '../superProfiles.js';
import { ConfirmDialog } from './ConfirmDialog.js';
import { Modal } from './Modal.js';
import { ModelSelector } from './ModelSelector.js';

interface Props {
  superId?: string | null;
  onChanged?: () => void;
}

function superStatusPill(
  enabled: boolean,
  killSwitch: boolean,
  globalKill: boolean,
  sandboxOk: boolean,
  live: boolean,
): { label: string; tone: 'error' | 'muted' | 'ok' } {
  if (globalKill) return { label: 'Killed (global)', tone: 'error' };
  if (killSwitch) return { label: 'Killed', tone: 'error' };
  if (!sandboxOk) return { label: 'Sandbox unavailable', tone: 'muted' };
  if (!enabled) return { label: 'Disabled', tone: 'muted' };
  return { label: live ? 'Running' : 'Ready', tone: 'ok' };
}

function maskCodeChips(items: readonly string[]) {
  if (items.length === 0) return 'none';
  return items.map((p) => (
    <code key={p} style={{ fontSize: 12, marginRight: 6 }}>{p}</code>
  ));
}

export function SuperAgentSettings({ superId: initialSuperId, onChanged }: Props) {
  const [agents, setAgents] = useState<SuperAgentListItem[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(initialSuperId ?? null);
  const [globalSettings, setGlobalSettings] = useState<SuperGlobalSettings>(SUPER_GLOBAL_DEFAULTS);
  const [sandboxReady, setSandboxReady] = useState<{ ok: boolean; reason?: string }>({
    ok: false,
    reason: 'not_checked',
  });
  const [loaded, setLoaded] = useState(false);
  const [exposure, setExposure] = useState<SuperExposureRow[]>([]);
  const [allProfiles, setAllProfiles] = useState<AgentProfile[]>([]);
  const [nameDraft, setNameDraft] = useState('');
  const [idleResetDraft, setIdleResetDraft] = useState('');
  const [tailMessagesDraft, setTailMessagesDraft] = useState('');
  const [newMask, setNewMask] = useState('');
  const [rulesDraft, setRulesDraft] = useState('');
  const [showRevokeConfirm, setShowRevokeConfirm] = useState(false);
  const [busyRevoke, setBusyRevoke] = useState(false);
  const [pendingRemovePattern, setPendingRemovePattern] = useState<string | null>(null);
  const [pendingDelegate, setPendingDelegate] = useState<{ projectId: string | null } | null>(null);
  const [showRestoreDefaults, setShowRestoreDefaults] = useState(false);
  const [showGlobalKillConfirm, setShowGlobalKillConfirm] = useState(false);
  const [showAllowOtherStep1, setShowAllowOtherStep1] = useState(false);
  const [showAllowOtherStep2, setShowAllowOtherStep2] = useState(false);
  const [showAllowOtherDisableConfirm, setShowAllowOtherDisableConfirm] = useState(false);
  const [allowOtherConfirmInput, setAllowOtherConfirmInput] = useState('');
  const [allowOtherError, setAllowOtherError] = useState<string | null>(null);
  const [busyAllowOther, setBusyAllowOther] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [jevReady, setJevReady] = useState(false);

  useEffect(() => {
    api.getDecisionSettings().then((d) => setJevReady(d.enabled && d.apiKeySet)).catch(() => {});
  }, []);

  useEffect(() => {
    if (initialSuperId) {
      setSelectedId(initialSuperId);
    }
  }, [initialSuperId]);

  const loadListAndProfiles = useCallback(async () => {
    try {
      const [listRes, profilesRes] = await Promise.all([
        listSuperAgents(),
        api.listProfiles().catch(() => [] as AgentProfile[]),
      ]);
      const nextAgents = Array.isArray(listRes.agents) ? listRes.agents : [];
      setAgents(nextAgents);
      setGlobalSettings(listRes.global ?? SUPER_GLOBAL_DEFAULTS);
      setSandboxReady(listRes.sandboxReady ?? { ok: false, reason: 'not_checked' });
      const rawProfiles = Array.isArray(profilesRes) ? profilesRes : [];
      setAllProfiles(rawProfiles);
      setSelectedId((prev) => {
        if (prev && nextAgents.some((a) => a.id === prev)) return prev;
        if (initialSuperId && nextAgents.some((a) => a.id === initialSuperId)) return initialSuperId;
        return nextAgents[0]?.id ?? null;
      });
      setLoaded(true);
      setError(null);
    } catch (err) {
      setLoaded(true);
      setError(err instanceof Error ? err.message : 'Failed to load Coordinator settings');
    }
  }, [initialSuperId]);

  useEffect(() => {
    void loadListAndProfiles();
  }, [loadListAndProfiles]);

  const superDto: SuperAgentDto | null =
    agents.find((a) => a.id === selectedId) ?? agents[0] ?? null;
  const activeSuperId = superDto?.id ?? null;

  useEffect(() => {
    setNameDraft(superDto?.name ?? '');
  }, [superDto?.id, superDto?.name]);

  useEffect(() => {
    setIdleResetDraft(superDto ? String(superDto.settings.idleResetMinutes) : '');
    setTailMessagesDraft(superDto ? String(superDto.settings.tailMessages) : '');
  }, [superDto?.id, superDto?.settings.idleResetMinutes, superDto?.settings.tailMessages]);

  useEffect(() => {
    setRulesDraft(superDto?.settings.rules ?? '');
  }, [superDto?.id, superDto?.settings.rules]);

  const loadExposure = useCallback(async (sid: string) => {
    try {
      const exposureRes = await getSuperExposure(sid);
      const rawRows = Array.isArray(exposureRes?.rows) ? exposureRes.rows : [];
      setExposure(sortExposureRows(rawRows));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load project exposure');
    }
  }, []);

  useEffect(() => {
    if (!activeSuperId) {
      setExposure([]);
      return;
    }
    void loadExposure(activeSuperId);
  }, [activeSuperId, loadExposure]);

  const patchSuper = async (patch: {
    name?: string;
    enabled?: boolean;
    profileId?: string | null;
    settings?: Partial<SuperSettings>;
  }) => {
    if (!activeSuperId) return;
    try {
      const res = await patchSuperAgent(activeSuperId, patch);
      setAgents((prev) =>
        prev.map((a) => (a.id === res.super.id ? { ...a, ...res.super } : a)),
      );
      setSandboxReady(res.sandboxReady ?? { ok: false, reason: 'not_checked' });
      setNameDraft(res.super?.name ?? '');
      onChanged?.();
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save Coordinator settings');
    }
  };

  const applyGlobalKillSwitch = async (next: boolean) => {
    try {
      const res = await setSuperGlobal({ killSwitch: next });
      setGlobalSettings(res.global);
      onChanged?.();
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update global kill switch');
    }
  };

  const confirmEnableAllowOther = async () => {
    setBusyAllowOther(true);
    setAllowOtherError(null);
    try {
      const res = await setSuperGlobal({ allowOtherAgents: true, confirm: allowOtherConfirmInput });
      setGlobalSettings(res.global);
      setShowAllowOtherStep2(false);
      setAllowOtherConfirmInput('');
      onChanged?.();
      setError(null);
    } catch (err) {
      setAllowOtherError(err instanceof Error ? err.message : 'Failed to enable non-Claude Coordinators');
    } finally {
      setBusyAllowOther(false);
    }
  };

  const confirmDisableAllowOther = async () => {
    setBusyAllowOther(true);
    try {
      const res = await setSuperGlobal({ allowOtherAgents: false });
      setGlobalSettings(res.global);
      setShowAllowOtherDisableConfirm(false);
      await loadListAndProfiles();
      onChanged?.();
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to disable non-Claude Coordinators');
    } finally {
      setBusyAllowOther(false);
    }
  };

  const applyGrant = async (projectId: string, target: SuperLevel | null) => {
    if (!activeSuperId) return;
    try {
      if (target === null) {
        await deleteSuperGrant(projectId, activeSuperId);
      } else {
        await putSuperGrant(projectId, target, activeSuperId);
      }
      await loadExposure(activeSuperId);
      onChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update grant');
    }
  };

  const handleChangeGrant = (projectId: string, level: SuperLevel | null) => {
    const prev = exposure.find((r) => r.projectId === projectId)?.level ?? null;
    if (needsDelegateConfirm(level, prev, superDto?.settings.autoApproveWorkRequests === true)) {
      setPendingDelegate({ projectId });
    } else {
      void applyGrant(projectId, level);
    }
  };

  const handleRevokeAll = async () => {
    if (!activeSuperId) return;
    setBusyRevoke(true);
    try {
      await revokeAllSuperGrants(activeSuperId);
      await loadExposure(activeSuperId);
      onChanged?.();
      setShowRevokeConfirm(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to revoke grants');
    } finally {
      setBusyRevoke(false);
    }
  };

  const commitIdleReset = () => {
    if (!superDto) return;
    const v = parseInt(idleResetDraft, 10);
    if (isNaN(v)) {
      setIdleResetDraft(String(superDto.settings.idleResetMinutes));
      return;
    }
    const clamped = Math.max(0, Math.min(1440, v));
    setIdleResetDraft(String(clamped));
    if (clamped !== superDto.settings.idleResetMinutes) {
      void patchSuper({ settings: { idleResetMinutes: clamped } });
    }
  };

  const commitTailMessages = () => {
    if (!superDto) return;
    const v = parseInt(tailMessagesDraft, 10);
    if (isNaN(v)) {
      setTailMessagesDraft(String(superDto.settings.tailMessages));
      return;
    }
    const clamped = Math.max(0, Math.min(20, v));
    setTailMessagesDraft(String(clamped));
    if (clamped !== superDto.settings.tailMessages) {
      void patchSuper({ settings: { tailMessages: clamped } });
    }
  };

  const handleAddMask = () => {
    if (!superDto) return;
    const trimmed = newMask.trim();
    if (!trimmed) return;
    const currentMasks = Array.isArray(superDto.settings?.masks) ? superDto.settings.masks : [];
    if (currentMasks.includes(trimmed)) {
      setNewMask('');
      return;
    }
    setNewMask('');
    void patchSuper({
      settings: { masks: [...currentMasks, trimmed] },
    });
  };

  const confirmRemoveMask = () => {
    const pattern = pendingRemovePattern;
    setPendingRemovePattern(null);
    if (!superDto || pattern === null) return;
    const currentMasks = Array.isArray(superDto.settings?.masks) ? superDto.settings.masks : [];
    void patchSuper({ settings: { masks: currentMasks.filter((m) => m !== pattern) } });
  };

  const applyRestoreMasks = (next: string[]) => {
    setShowRestoreDefaults(false);
    void patchSuper({ settings: { masks: next } });
  };

  if (!loaded) {
    return (
      <div className="settings-section">
        <div className="settings-section-title">Coordinator</div>
        <div className="settings-card">
          <div className="settings-card-body">
            <p className="modal-hint">Loading Coordinator settings…</p>
          </div>
        </div>
      </div>
    );
  }

  const profiles = profilesForSuperProject(allProfiles, globalSettings.allowOtherAgents);
  const unlockRows = superUnlockList();
  const adapterLabels = Object.values(SUPER_ADAPTERS).map((a) => a.label);
  const eligibleAgentsText = adapterLabels.length > 1
    ? `${adapterLabels.slice(0, -1).join(', ')} or ${adapterLabels[adapterLabels.length - 1]}`
    : (adapterLabels[0] ?? 'Claude Code');

  const globalModals = (
    <>
      {showGlobalKillConfirm && (
        <ConfirmDialog
          title="Enable global kill switch?"
          body="Stops every Coordinator's sessions and expires pending cards."
          confirmLabel="Enable global kill switch"
          danger
          onConfirm={() => {
            setShowGlobalKillConfirm(false);
            void applyGlobalKillSwitch(true);
          }}
          onCancel={() => setShowGlobalKillConfirm(false)}
        />
      )}

      {showAllowOtherStep1 && (
        <ConfirmDialog
          title="Allow non-Claude Coordinators?"
          body={(
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              {unlockRows.map((row) => (
                <div key={row.agentType}>
                  <strong>{row.label}</strong>
                  <div style={{ marginTop: 2 }}>
                    Tierwyn cannot strip this agent&apos;s MCP config; the Coordinator sandbox hides your real config and blocks the network except{' '}
                    <code>{row.egressHosts.join(', ')}</code>.
                  </div>
                  {row.agentType === 'codex' && (
                    <div style={{ marginTop: 4 }}>
                      Credentials are copied one-way from <code>~/.codex/auth.json</code> into the Coordinator sandbox. If Codex rotates its refresh token inside the sandbox, your host login can be invalidated and require re-running <code>codex login</code> on the host (or using an API key in Settings → Agents → Environment).
                    </div>
                  )}
                  {!row.providerToolsOff && (
                    <div style={{ color: 'var(--error, var(--c-red-500))', marginTop: 4 }}>
                      Can send web-search queries from the provider, outside the sandbox.
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
          confirmLabel="Continue"
          danger
          onConfirm={() => {
            setShowAllowOtherStep1(false);
            setAllowOtherConfirmInput('');
            setAllowOtherError(null);
            setShowAllowOtherStep2(true);
          }}
          onCancel={() => setShowAllowOtherStep1(false)}
        />
      )}

      {showAllowOtherStep2 && (
        <Modal
          title="Confirm non-Claude Coordinators"
          onClose={() => {
            if (!busyAllowOther) {
              setShowAllowOtherStep2(false);
              setAllowOtherError(null);
            }
          }}
        >
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (superConfirmMatches(allowOtherConfirmInput) && !busyAllowOther) {
                void confirmEnableAllowOther();
              }
            }}
            style={{ display: 'flex', flexDirection: 'column', gap: 12 }}
          >
            <p style={{ margin: 0, fontSize: 14, color: 'var(--text-2)' }}>
              Type <code>{SUPER_OTHER_AGENTS_CONFIRM}</code> to confirm.
            </p>
            <input
              type="text"
              className="modal-input"
              placeholder={SUPER_OTHER_AGENTS_CONFIRM}
              value={allowOtherConfirmInput}
              onChange={(e) => setAllowOtherConfirmInput(e.target.value)}
              autoFocus
            />
            {allowOtherError && <p className="field-error" style={{ margin: 0 }}>{allowOtherError}</p>}
            <div className="modal-footer">
              <button
                type="button"
                className="modal-btn"
                disabled={busyAllowOther}
                onClick={() => {
                  setShowAllowOtherStep2(false);
                  setAllowOtherError(null);
                }}
              >
                Cancel
              </button>
              <button
                type="submit"
                className="modal-btn danger"
                disabled={busyAllowOther || !superConfirmMatches(allowOtherConfirmInput)}
              >
                {busyAllowOther ? 'Enabling…' : 'Enable'}
              </button>
            </div>
          </form>
        </Modal>
      )}

      {showAllowOtherDisableConfirm && (
        <ConfirmDialog
          title="Disable non-Claude Coordinators?"
          body="Codex Coordinators will be disabled and stopped. Grants are kept."
          confirmLabel={busyAllowOther ? 'Disabling…' : 'Disable'}
          danger
          onConfirm={() => {
            void confirmDisableAllowOther();
          }}
          onCancel={() => setShowAllowOtherDisableConfirm(false)}
        />
      )}
    </>
  );

  const globalKillBanner = globalSettings.killSwitch ? (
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
      <span>Global kill switch is on: all Coordinators are halted.</span>
      <button
        type="button"
        className="modal-btn"
        onClick={() => {
          void applyGlobalKillSwitch(false);
        }}
      >
        Turn off
      </button>
    </div>
  ) : null;

  const globalControls = (
    <div className="settings-card" id="super-global-controls">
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
              Stops every Coordinator&apos;s sessions and expires pending cards.
            </div>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={globalSettings.killSwitch}
            className={`toggle-switch${globalSettings.killSwitch ? ' on' : ''}`}
            onClick={() => {
              if (!globalSettings.killSwitch) {
                setShowGlobalKillConfirm(true);
              } else {
                void applyGlobalKillSwitch(false);
              }
            }}
          >
            <span className="toggle-knob" />
          </button>
        </div>

        <div className="settings-row">
          <div className="settings-row-label">
            <strong>Allow other agents ({unlockRows.map((r) => r.label).join(', ')})</strong>
            <div className="settings-row-desc">
              Unlock non-Claude Coordinators inside the Coordinator sandbox.
            </div>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={globalSettings.allowOtherAgents}
            className={`toggle-switch${globalSettings.allowOtherAgents ? ' on' : ''}`}
            onClick={() => {
              if (!globalSettings.allowOtherAgents) {
                setShowAllowOtherStep1(true);
              } else {
                setShowAllowOtherDisableConfirm(true);
              }
            }}
          >
            <span className="toggle-knob" />
          </button>
        </div>
      </div>
    </div>
  );

  const globalZone = (
    <>
      <div className="settings-section-title">All Coordinators</div>
      {globalControls}
    </>
  );

  if (!superDto) {
    return (
      <div className="settings-section super-agent-settings">
        <div className="settings-section-title">Coordinator</div>
        {error && <p className="field-error">{error}</p>}
        {globalKillBanner}
        <div className="settings-card">
          <div className="settings-card-body">
            <p className="modal-hint">
              No Coordinators yet. Use the + button in the Coordinators sidebar group to create one.
            </p>
          </div>
        </div>
        {globalZone}
        {globalModals}
      </div>
    );
  }

  const s = superDto.settings;
  const masks = Array.isArray(s?.masks) ? s.masks : [];
  const rulesBytes = new TextEncoder().encode(rulesDraft.trim()).length;
  const rulesOver = rulesBytes > RULES_MAX_BYTES;
  const alwaysMasks = Array.isArray(SUPER_ALWAYS_MASKS) ? SUPER_ALWAYS_MASKS : [];
  const missingDefaults = DEFAULT_SUPER_MASKS.filter((d) => !masks.includes(d));
  const customMasks = masks.filter((m) => !DEFAULT_SUPER_MASKS.includes(m));
  const mergeWouldChange = missingDefaults.length > 0;
  const statusPill = superStatusPill(
    superDto.enabled,
    s.killSwitch,
    globalSettings.killSwitch,
    sandboxReady.ok,
    agents.some((x) => x.id === superDto.id && x.live),
  );
  const noProjectsGranted = hasZeroGrantedProjects(exposure.map(exposureBadge));

  return (
    <div className="settings-section super-agent-settings">
      <div className="settings-section-title">Coordinator</div>
      {error && <p className="field-error">{error}</p>}
      {globalKillBanner}

      <div className="settings-card">
        <div className="settings-card-header">
          <div className="settings-card-title-group">
            {agents.length > 1 ? (
              <SelectDropdown
                searchable
                placement="bottom"
                value={activeSuperId ?? ''}
                onChange={(val) => setSelectedId(val)}
                options={agents.map((a) => ({
                  value: a.id,
                  label: a.name,
                  badge: a.enabled ? undefined : 'Disabled',
                }))}
              />
            ) : (
              <span className="settings-card-title">{superDto.name}</span>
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
              aria-label="Enable Coordinator"
              aria-checked={superDto.enabled}
              disabled={!sandboxReady.ok && !superDto.enabled}
              className={`toggle-switch${superDto.enabled ? ' on' : ''}`}
              onClick={() => {
                void patchSuper({ enabled: !superDto.enabled });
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
          {noProjectsGranted && (
            <p className="modal-hint" style={{ margin: 0 }}>
              No projects granted yet: grant access below before enabling.
            </p>
          )}

          <div className="settings-grid-2">
            <div className="modal-field">
              <label className="modal-label" htmlFor="super-name">Display name</label>
              <input
                id="super-name"
                type="text"
                className="modal-input"
                value={nameDraft}
                onChange={(e) => setNameDraft(e.target.value)}
                onBlur={() => {
                  const trimmed = nameDraft.trim();
                  if (trimmed && trimmed !== superDto.name) {
                    void patchSuper({ name: trimmed });
                  } else {
                    setNameDraft(superDto.name);
                  }
                }}
              />
            </div>

            <div className="modal-field">
              <span className="modal-label">Model</span>
              <ModelSelector
                profiles={profiles}
                profilesLoaded={loaded}
                selectedProfileId={superDto.profileId ?? ''}
                onChange={(val) => {
                  void patchSuper({ profileId: val || null });
                }}
                placement="bottom"
                allowEmpty
                emptyOptionLabel="Default"
              />
              {profiles.length === 0 && (
                <p className="modal-hint">
                  {globalSettings.allowOtherAgents
                    ? `No ${eligibleAgentsText} models in the catalogue. Enable one under Settings → Agents, then pick it here.`
                    : 'No Claude Code models in the catalogue. Enable one under Settings → Agents, then pick it here. Coordinator is claude-code only.'}
                </p>
              )}
            </div>
          </div>

          <div className="super-agent-emergency-stop">
            <div className="modal-label">Emergency stop</div>
            <div className="settings-row">
              <div className="settings-row-label">
                <strong>Kill switch</strong>
                <div className="settings-row-desc">
                  {globalSettings.killSwitch
                    ? 'Global kill switch is also active below.'
                    : "Halts this agent's sessions and expires its pending cards. Stays halted until turned off; Enable alone won't resume it."}
                </div>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={s.killSwitch}
                className={`toggle-switch${s.killSwitch ? ' on' : ''}`}
                onClick={() => {
                  void patchSuper({ settings: { killSwitch: !s.killSwitch } });
                }}
              >
                <span className="toggle-knob" />
              </button>
            </div>
          </div>
        </div>
      </div>

      <div className="settings-card">
        <div className="settings-card-header">
          <div className="settings-card-title-group">
            <span className="settings-card-title">Access</span>
          </div>
          <button
            type="button"
            className="modal-btn danger"
            onClick={() => setShowRevokeConfirm(true)}
          >
            Revoke all grants
          </button>
        </div>
        <div className="settings-card-body">
          {exposure.length === 0 ? (
            <div className="modal-hint">No projects found.</div>
          ) : (
            <div className="exposure-table-scroll">
              <ProjectAccessTable rows={exposure.map(coordinatorRow)} onChange={handleChangeGrant} />
            </div>
          )}
          <div className="super-agent-masks-block">
            <div className="modal-label">Hidden files (masks)</div>
            <div className="modal-hint">Always masked: {alwaysMasks.join(', ')}</div>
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
                      onClick={() => setPendingRemovePattern(m)}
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
                placeholder="Add mask glob (e.g. *.pem)"
                value={newMask}
                onChange={(e) => setNewMask(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    handleAddMask();
                  }
                }}
              />
              <button type="button" className="modal-btn" onClick={handleAddMask}>
                Add
              </button>
              <button type="button" className="modal-btn" onClick={() => setShowRestoreDefaults(true)}>
                Restore defaults…
              </button>
            </div>
          </div>
        </div>
      </div>

      <div className="settings-card">
        <div className="settings-card-header">
          <div className="settings-card-title-group">
            <span className="settings-card-title">Rules</span>
          </div>
          <button
            type="button"
            className="modal-btn"
            disabled={rulesOver || rulesDraft.trim() === s.rules}
            onClick={() => void patchSuper({ settings: { rules: rulesDraft.trim() } })}
          >
            Save rules
          </button>
        </div>
        <div className="settings-card-body">
          <label className="modal-label" htmlFor="super-rules-text">
            Standing rules for this Coordinator (not shared with project rules or presets)
          </label>
          <textarea
            id="super-rules-text"
            className="modal-input rules-textarea"
            value={rulesDraft}
            onChange={(e) => setRulesDraft(e.target.value)}
            rows={8}
            spellCheck={false}
          />
          <div className={`modal-hint${rulesOver ? ' rules-over' : ''}`}>
            {rulesBytes} / {RULES_MAX_BYTES} bytes
            {rulesOver ? ' — too long to save' : ''}
          </div>
        </div>
      </div>

      <div className="settings-card">
        <div className="settings-card-header">
          <div className="settings-card-title-group">
            <span className="settings-card-title">Work requests</span>
          </div>
        </div>
        <div className="settings-card-body">
          <div className="settings-row">
            <div className="settings-row-label">
              <strong>Auto-approve work requests</strong>
              <div className="settings-row-desc">
                Work you asked for starts without waiting for an approval card. Plans, cards with notes (unless the Jev note check below passes), ideas the Coordinator proposes itself, and requests where it had to guess which model you meant always need your click. Read + delegate access, limits, and the kill switch still apply.
              </div>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={s.autoApproveWorkRequests}
              className={`toggle-switch${s.autoApproveWorkRequests ? ' on' : ''}`}
              onClick={() => {
                if (!s.autoApproveWorkRequests && exposure.some((r) => r.level === 'request')) {
                  setPendingDelegate({ projectId: null });
                } else {
                  void patchSuper({ settings: { autoApproveWorkRequests: !s.autoApproveWorkRequests } });
                }
              }}
            >
              <span className="toggle-knob" />
            </button>
          </div>
          <div className="settings-row">
            <div className="settings-row-label">
              <strong>Check card notes with Jev</strong>
              <div className="settings-row-desc">
                With auto-approve on, a single-request card with notes can start without your click if Jev finds nothing risky. The note text, goal, “done when” text and your request are sent to TypeSafe. This is a filter, not a security barrier. Plans and multi-request cards with notes still wait.
                {!jevReady && ' Jev is not set up, so cards with notes wait: turn it on and add a key under Settings → General → Jev.'}
              </div>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={s.jevNoteCheck}
              aria-label="Check card notes with Jev"
              disabled={!jevReady && !s.jevNoteCheck}
              className={`toggle-switch${s.jevNoteCheck ? ' on' : ''}`}
              onClick={() => void patchSuper({ settings: { jevNoteCheck: !s.jevNoteCheck } })}
            >
              <span className="toggle-knob" />
            </button>
          </div>
          <div className="settings-grid-2">
            <div className="modal-field">
              <label className="modal-label" htmlFor="super-limit-open">Max open requests</label>
              <input
                id="super-limit-open"
                type="number"
                className="modal-input"
                min={1}
                max={50}
                value={s.limits.maxOpenRequests}
                onChange={(e) => {
                  const v = parseInt(e.target.value, 10);
                  if (!isNaN(v)) void patchSuper({ settings: { limits: { ...s.limits, maxOpenRequests: v } } });
                }}
              />
            </div>
            <div className="modal-field">
              <label className="modal-label" htmlFor="super-limit-project">Max open per project</label>
              <input
                id="super-limit-project"
                type="number"
                className="modal-input"
                min={1}
                max={20}
                value={s.limits.maxOpenPerProject}
                onChange={(e) => {
                  const v = parseInt(e.target.value, 10);
                  if (!isNaN(v)) void patchSuper({ settings: { limits: { ...s.limits, maxOpenPerProject: v } } });
                }}
              />
            </div>
            <div className="modal-field">
              <label className="modal-label" htmlFor="super-limit-card">Max projects per card</label>
              <input
                id="super-limit-card"
                type="number"
                className="modal-input"
                min={1}
                max={20}
                value={s.limits.maxProjectsPerCard}
                onChange={(e) => {
                  const v = parseInt(e.target.value, 10);
                  if (!isNaN(v)) void patchSuper({ settings: { limits: { ...s.limits, maxProjectsPerCard: v } } });
                }}
              />
            </div>
            <div className="modal-field">
              <label className="modal-label" htmlFor="super-limit-self">Max self-proposed / day</label>
              <input
                id="super-limit-self"
                type="number"
                className="modal-input"
                min={0}
                max={100}
                value={s.limits.maxSelfProposedPerDay}
                onChange={(e) => {
                  const v = parseInt(e.target.value, 10);
                  if (!isNaN(v)) void patchSuper({ settings: { limits: { ...s.limits, maxSelfProposedPerDay: v } } });
                }}
              />
            </div>
            <div className="modal-field">
              <label className="modal-label" htmlFor="super-limit-quota">Quota floor (%)</label>
              <input
                id="super-limit-quota"
                type="number"
                className="modal-input"
                min={0}
                max={100}
                value={s.limits.quotaFloorPct}
                onChange={(e) => {
                  const v = parseInt(e.target.value, 10);
                  if (!isNaN(v)) void patchSuper({ settings: { limits: { ...s.limits, quotaFloorPct: v } } });
                }}
              />
            </div>
          </div>
        </div>
      </div>

      <div className="settings-card">
        <div className="settings-card-header">
          <div className="settings-card-title-group">
            <span className="settings-card-title">Timing</span>
          </div>
        </div>
        <div className="settings-card-body">
          <div className="settings-grid-2">
            <div className="modal-field">
              <label className="modal-label" htmlFor="super-timing-stuck">Stuck timeout (h, 0 = never)</label>
              <input
                id="super-timing-stuck"
                type="number"
                className="modal-input"
                min={0}
                max={168}
                value={s.stuckTimeoutHours}
                onChange={(e) => {
                  const v = parseInt(e.target.value, 10);
                  if (!isNaN(v)) void patchSuper({ settings: { stuckTimeoutHours: v } });
                }}
              />
            </div>
            <div className="modal-field">
              <label className="modal-label" htmlFor="super-timing-ttl">Card TTL (h)</label>
              <input
                id="super-timing-ttl"
                type="number"
                className="modal-input"
                min={1}
                max={720}
                value={s.cardTtlHours}
                onChange={(e) => {
                  const v = parseInt(e.target.value, 10);
                  if (!isNaN(v)) void patchSuper({ settings: { cardTtlHours: v } });
                }}
              />
            </div>
            <div className="modal-field">
              <label className="modal-label" htmlFor="super-timing-continue">Continue window (days)</label>
              <input
                id="super-timing-continue"
                type="number"
                className="modal-input"
                min={1}
                max={90}
                value={s.continueWithinDays}
                onChange={(e) => {
                  const v = parseInt(e.target.value, 10);
                  if (!isNaN(v)) void patchSuper({ settings: { continueWithinDays: v } });
                }}
              />
            </div>
            <div className="modal-field">
              <label className="modal-label" htmlFor="super-timing-idle-reset">Idle reset (minutes, 0 = always fresh)</label>
              <input
                id="super-timing-idle-reset"
                type="number"
                className="modal-input"
                min={0}
                max={1440}
                value={idleResetDraft}
                onChange={(e) => setIdleResetDraft(e.target.value)}
                onBlur={commitIdleReset}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.currentTarget.blur();
                  }
                }}
              />
            </div>
            <div className="modal-field">
              <label className="modal-label" htmlFor="super-timing-tail-messages">Tail messages on reset (0 = none)</label>
              <input
                id="super-timing-tail-messages"
                type="number"
                className="modal-input"
                min={0}
                max={20}
                value={tailMessagesDraft}
                onChange={(e) => setTailMessagesDraft(e.target.value)}
                onBlur={commitTailMessages}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.currentTarget.blur();
                  }
                }}
              />
            </div>
          </div>
        </div>
      </div>

      {globalZone}

      {globalModals}

      {pendingDelegate && (
        <DelegateConfirm
          name={superDto.name}
          onConfirm={() => {
            // projectId null = turning auto-approve on; otherwise granting Read + delegate.
            if (pendingDelegate.projectId) void applyGrant(pendingDelegate.projectId, 'request');
            else void patchSuper({ settings: { autoApproveWorkRequests: true } });
            setPendingDelegate(null);
          }}
          onCancel={() => setPendingDelegate(null)}
        />
      )}

      {showRevokeConfirm && (
        <ConfirmDialog
          title={`Revoke all grants for ${superDto.name}?`}
          body="This will remove Coordinator access from all projects for this Coordinator."
          confirmLabel={busyRevoke ? 'Revoking…' : 'Revoke all'}
          danger
          onConfirm={() => {
            void handleRevokeAll();
          }}
          onCancel={() => setShowRevokeConfirm(false)}
        />
      )}

      {pendingRemovePattern !== null && (
        <ConfirmDialog
          title="Remove mask?"
          body={(
            <>
              Unmask <code>{pendingRemovePattern}</code>? The Coordinator will be able to read matching files in granted projects. Live Coordinator sessions restart.
            </>
          )}
          confirmLabel="Remove"
          danger
          onConfirm={confirmRemoveMask}
          onCancel={() => setPendingRemovePattern(null)}
        />
      )}

      {showRestoreDefaults && (
        <Modal title="Restore default masks" onClose={() => setShowRestoreDefaults(false)}>
          <div style={{ fontSize: '14px', color: 'var(--text-2)', lineHeight: 1.6 }}>
            <p style={{ margin: '0 0 8px' }}>Defaults: {maskCodeChips(DEFAULT_SUPER_MASKS)}</p>
            <p style={{ margin: '0 0 8px' }}>Missing now: {maskCodeChips(missingDefaults)}</p>
            <p style={{ margin: customMasks.length > 0 ? '0 0 8px' : 0 }}>
              Custom masks: {maskCodeChips(customMasks)}
            </p>
            {customMasks.length > 0 && (
              <p style={{ margin: 0 }}>Reset removes: {maskCodeChips(customMasks)}</p>
            )}
            {!mergeWouldChange && (
              <p className="modal-hint" style={{ margin: '8px 0 0' }}>All defaults present</p>
            )}
          </div>
          <div className="modal-footer">
            <button type="button" className="modal-btn" onClick={() => setShowRestoreDefaults(false)} autoFocus>
              Cancel
            </button>
            <button
              type="button"
              className="modal-btn primary"
              disabled={!mergeWouldChange}
              title={mergeWouldChange ? undefined : 'All defaults present'}
              onClick={() => applyRestoreMasks([...new Set([...masks, ...DEFAULT_SUPER_MASKS])])}
            >
              Merge
            </button>
            <button
              type="button"
              className="modal-btn danger"
              onClick={() => applyRestoreMasks([...DEFAULT_SUPER_MASKS])}
            >
              Reset to defaults only
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}
