import { useCallback, useEffect, useState } from 'react';
import {
  SUPER_ALWAYS_MASKS,
  type AgentProfile,
  type SuperAgentDto,
  type SuperExposureRow,
  type SuperLevel,
  type SuperSettings,
} from '@tierwyn/shared';
import {
  api,
  deleteSuperGrant,
  getSuperExposure,
  getSuperSettings,
  putSuperGrant,
  revokeAllSuperGrants,
  saveSuperSettings,
} from '../api.js';
import { exposureBadge, nextLevel, sortExposureRows } from '../superExposure.js';
import { ConfirmDialog } from './ConfirmDialog.js';

interface Props {
  onChanged?: () => void;
}

const LEVEL_LABELS: Record<string, string> = {
  none: 'None',
  observe: 'Observe',
  request: 'Request',
  blocked: 'Blocked',
};

export function SuperAgentSettings({ onChanged }: Props) {
  const [superDto, setSuperDto] = useState<SuperAgentDto | null>(null);
  const [sandboxReady, setSandboxReady] = useState<{ ok: boolean; reason?: string }>({
    ok: false,
    reason: 'not_checked',
  });
  const [exposure, setExposure] = useState<SuperExposureRow[]>([]);
  const [profiles, setProfiles] = useState<AgentProfile[]>([]);
  const [nameDraft, setNameDraft] = useState('');
  const [newMask, setNewMask] = useState('');
  const [showRevokeConfirm, setShowRevokeConfirm] = useState(false);
  const [busyRevoke, setBusyRevoke] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadAll = useCallback(async () => {
    try {
      const [settingsRes, exposureRes, profilesRes] = await Promise.all([
        getSuperSettings(),
        getSuperExposure(),
        api.listAgents().catch(() => [] as AgentProfile[]),
      ]);
      setSuperDto(settingsRes.super);
      setSandboxReady(settingsRes.sandboxReady);
      setNameDraft(settingsRes.super.name);
      setExposure(sortExposureRows(exposureRes.rows));
      setProfiles(
        profilesRes.filter((p): p is AgentProfile => 'agentType' in p && p.enabled && p.agentType === 'claude-code'),
      );
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load Super Agent settings');
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const patchSuper = async (patch: {
    name?: string;
    enabled?: boolean;
    profileId?: string | null;
    settings?: Partial<SuperSettings>;
  }) => {
    try {
      const res = await saveSuperSettings(patch);
      setSuperDto(res.super);
      setSandboxReady(res.sandboxReady);
      setNameDraft(res.super.name);
      onChanged?.();
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save Super Agent settings');
    }
  };

  const handleCycleGrant = async (row: SuperExposureRow) => {
    if (row.blocked === 'host_opt_in') return;
    const target = nextLevel(row.level);
    try {
      if (target === null) {
        await deleteSuperGrant(row.projectId);
      } else {
        await putSuperGrant(row.projectId, target);
      }
      const exp = await getSuperExposure();
      setExposure(sortExposureRows(exp.rows));
      onChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update grant');
    }
  };

  const handleRevokeAll = async () => {
    setBusyRevoke(true);
    try {
      await revokeAllSuperGrants();
      const exp = await getSuperExposure();
      setExposure(sortExposureRows(exp.rows));
      onChanged?.();
      setShowRevokeConfirm(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to revoke grants');
    } finally {
      setBusyRevoke(false);
    }
  };

  const handleAddMask = () => {
    if (!superDto) return;
    const trimmed = newMask.trim();
    if (!trimmed) return;
    if (superDto.settings.masks.includes(trimmed)) {
      setNewMask('');
      return;
    }
    setNewMask('');
    void patchSuper({
      settings: { masks: [...superDto.settings.masks, trimmed] },
    });
  };

  const handleRemoveMask = (idx: number) => {
    if (!superDto) return;
    const next = superDto.settings.masks.filter((_, i) => i !== idx);
    void patchSuper({ settings: { masks: next } });
  };

  if (!superDto) {
    return (
      <div className="settings-section">
        {error ? <p className="field-error">{error}</p> : <p className="muted">Loading Super Agent settings…</p>}
      </div>
    );
  }

  const s = superDto.settings;

  return (
    <div className="settings-section super-agent-settings">
      {error && <p className="field-error">{error}</p>}

      <div className="settings-row">
        <div className="settings-row-label">
          <strong>Enable Super Agent</strong>
          <div className="settings-row-desc">
            {sandboxReady.ok
              ? 'Run the Overseer in an isolated sandbox with read-only access to granted projects.'
              : `Disabled: ${sandboxReady.reason ?? 'sandbox unavailable'}`}
          </div>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={superDto.enabled}
          disabled={!sandboxReady.ok && !superDto.enabled}
          className={`toggle-switch${superDto.enabled ? ' on' : ''}`}
          onClick={() => {
            void patchSuper({ enabled: !superDto.enabled });
          }}
        />
      </div>

      <div className="settings-row">
        <div className="settings-row-label">
          <label htmlFor="super-name">Display name</label>
        </div>
        <input
          id="super-name"
          type="text"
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

      <div className="settings-row">
        <div className="settings-row-label">
          <label htmlFor="super-profile">Model (claude-code)</label>
        </div>
        <select
          id="super-profile"
          value={superDto.profileId ?? ''}
          onChange={(e) => {
            void patchSuper({ profileId: e.target.value || null });
          }}
        >
          <option value="">Default</option>
          {profiles.map((p) => (
            <option key={p.id} value={p.id}>
              {p.label}
            </option>
          ))}
        </select>
      </div>

      <h4>Limits</h4>
      <div className="settings-grid">
        <label>
          Max open requests
          <input
            type="number"
            min={1}
            max={50}
            value={s.limits.maxOpenRequests}
            onChange={(e) => {
              const v = parseInt(e.target.value, 10);
              if (!isNaN(v)) void patchSuper({ settings: { limits: { ...s.limits, maxOpenRequests: v } } });
            }}
          />
        </label>
        <label>
          Max open per project
          <input
            type="number"
            min={1}
            max={20}
            value={s.limits.maxOpenPerProject}
            onChange={(e) => {
              const v = parseInt(e.target.value, 10);
              if (!isNaN(v)) void patchSuper({ settings: { limits: { ...s.limits, maxOpenPerProject: v } } });
            }}
          />
        </label>
        <label>
          Max projects per card
          <input
            type="number"
            min={1}
            max={20}
            value={s.limits.maxProjectsPerCard}
            onChange={(e) => {
              const v = parseInt(e.target.value, 10);
              if (!isNaN(v)) void patchSuper({ settings: { limits: { ...s.limits, maxProjectsPerCard: v } } });
            }}
          />
        </label>
        <label>
          Max self-proposed / day
          <input
            type="number"
            min={0}
            max={100}
            value={s.limits.maxSelfProposedPerDay}
            onChange={(e) => {
              const v = parseInt(e.target.value, 10);
              if (!isNaN(v)) void patchSuper({ settings: { limits: { ...s.limits, maxSelfProposedPerDay: v } } });
            }}
          />
        </label>
        <label>
          Quota floor (%)
          <input
            type="number"
            min={0}
            max={100}
            value={s.limits.quotaFloorPct}
            onChange={(e) => {
              const v = parseInt(e.target.value, 10);
              if (!isNaN(v)) void patchSuper({ settings: { limits: { ...s.limits, quotaFloorPct: v } } });
            }}
          />
        </label>
      </div>

      <h4>Timing</h4>
      <div className="settings-grid">
        <label>
          Stuck timeout (h, 0 = never)
          <input
            type="number"
            min={0}
            max={168}
            value={s.stuckTimeoutHours}
            onChange={(e) => {
              const v = parseInt(e.target.value, 10);
              if (!isNaN(v)) void patchSuper({ settings: { stuckTimeoutHours: v } });
            }}
          />
        </label>
        <label>
          Card TTL (h)
          <input
            type="number"
            min={1}
            max={720}
            value={s.cardTtlHours}
            onChange={(e) => {
              const v = parseInt(e.target.value, 10);
              if (!isNaN(v)) void patchSuper({ settings: { cardTtlHours: v } });
            }}
          />
        </label>
        <label>
          Continue window (days)
          <input
            type="number"
            min={1}
            max={90}
            value={s.continueWithinDays}
            onChange={(e) => {
              const v = parseInt(e.target.value, 10);
              if (!isNaN(v)) void patchSuper({ settings: { continueWithinDays: v } });
            }}
          />
        </label>
      </div>

      <h4>Masks</h4>
      <p className="settings-row-desc">Always masked: {SUPER_ALWAYS_MASKS.join(', ')}</p>
      <div className="masks-list">
        {s.masks.map((m, idx) => (
          <div key={`${m}-${idx}`} className="mask-row">
            <code>{m}</code>
            <button type="button" className="btn-ghost btn-sm" onClick={() => handleRemoveMask(idx)}>
              Remove
            </button>
          </div>
        ))}
        <div className="mask-add-row">
          <input
            type="text"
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
          <button type="button" className="btn-secondary btn-sm" onClick={handleAddMask}>
            Add
          </button>
        </div>
      </div>

      <div className="settings-row">
        <div className="settings-row-label">
          <strong>Kill switch</strong>
          <div className="settings-row-desc">Immediately halt all Super Agent activity.</div>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={s.killSwitch}
          className={`toggle-switch${s.killSwitch ? ' on' : ''}`}
          onClick={() => {
            void patchSuper({ settings: { killSwitch: !s.killSwitch } });
          }}
        />
      </div>

      <div className="settings-row" style={{ marginTop: 16 }}>
        <h4>Project Exposure</h4>
        <button
          type="button"
          className="btn-danger btn-sm"
          onClick={() => setShowRevokeConfirm(true)}
        >
          Revoke all grants
        </button>
      </div>

      <table className="exposure-table">
        <thead>
          <tr>
            <th>Project</th>
            <th>Host</th>
            <th>Level</th>
            <th>Host Opt-in</th>
            <th>Masks</th>
          </tr>
        </thead>
        <tbody>
          {exposure.map((row) => {
            const badge = exposureBadge(row);
            return (
              <tr key={row.projectId}>
                <td>{row.projectName}</td>
                <td>{row.hostName ?? 'Hub'}</td>
                <td>
                  <button
                    type="button"
                    className={`btn-sm exposure-level-${badge}`}
                    disabled={row.blocked === 'host_opt_in'}
                    onClick={() => {
                      void handleCycleGrant(row);
                    }}
                  >
                    {LEVEL_LABELS[badge]}
                  </button>
                  {row.blocked === 'host_opt_in' && (
                    <div className="settings-row-desc">
                      Blocked by host: enable Super access in Settings → Remote Hosts
                    </div>
                  )}
                </td>
                <td>{row.hostId === null ? 'N/A' : row.hostOptIn ? 'Enabled' : 'Disabled'}</td>
                <td>masks apply</td>
              </tr>
            );
          })}
        </tbody>
      </table>

      {showRevokeConfirm && (
        <ConfirmDialog
          title="Revoke all Super Agent grants?"
          body="This will remove Super Agent access from all projects."
          confirmLabel={busyRevoke ? 'Revoking…' : 'Revoke all'}
          danger
          onConfirm={() => {
            void handleRevokeAll();
          }}
          onCancel={() => setShowRevokeConfirm(false)}
        />
      )}
    </div>
  );
}
