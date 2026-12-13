import { useState, useEffect, useMemo } from 'react';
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
  createAssistant,
  getAssistantAdapters,
  getAssistantNetworkSuggestions,
  putAssistantGrants,
  type AssistantAdapterSupported,
  type AssistantAdapterUnsupported,
} from '../api.js';
import { summariseReach } from '../assistantSummary.js';
import { grantableProjects } from '../isolatedChat.js';
import { Modal } from './Modal.js';

export interface NewPrivateAssistantModalProps {
  projects: Project[];
  global: PrivateAssistantsGlobal;
  onClose: () => void;
  onCreated: (assistant: AssistantDto, opts?: { grantError?: string }) => void;
  onOpenSettings?: () => void;
}

export function NewPrivateAssistantModal({
  projects,
  global,
  onClose,
  onCreated,
  onOpenSettings,
}: NewPrivateAssistantModalProps) {
  const [name, setName] = useState('');
  const [supported, setSupported] = useState<AssistantAdapterSupported[]>([]);
  const [unsupported, setUnsupported] = useState<AssistantAdapterUnsupported[]>([]);
  const [capabilityProfiles, setCapabilityProfiles] = useState<CapabilityProfile[]>([]);
  const [selectedCapabilityId, setSelectedCapabilityId] = useState<string>(FALLBACK_CAPABILITY_PROFILE_ID);
  const [publicNet, setPublicNet] = useState(false);
  const [privateNet, setPrivateNet] = useState(false);
  const [localRules, setLocalRules] = useState<LocalRule[]>([]);
  const [selectedProjectIds, setSelectedProjectIds] = useState<string[]>([]);
  const [trifectaConfirm, setTrifectaConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const ac = new AbortController();
    getAssistantAdapters(ac.signal)
      .then((res) => {
        setSupported(res.supported);
        setUnsupported(res.unsupported);
      })
      .catch(() => {});
    api.getCapabilityProfilesSettings()
      .then((res) => {
        const rows = res.profiles ?? [];
        setCapabilityProfiles(rows);
        if (!rows.some((p) => p.id === FALLBACK_CAPABILITY_PROFILE_ID)) {
          setCapabilityProfiles((prev) => [
            { id: FALLBACK_CAPABILITY_PROFILE_ID, label: 'Minimal', plugins: [], usage: false },
            ...prev,
          ]);
        }
      })
      .catch(() => {
        setCapabilityProfiles([
          { id: FALLBACK_CAPABILITY_PROFILE_ID, label: 'Minimal', plugins: [], usage: false },
        ]);
      });
    return () => ac.abort();
  }, []);

  const readableProjects = useMemo(() => grantableProjects(projects), [projects]);

  const handleTogglePrivate = async (checked: boolean) => {
    setPrivateNet(checked);
    if (checked && localRules.length === 0) {
      try {
        const res = await getAssistantNetworkSuggestions();
        if (res.suggestions.length > 0) {
          const first = res.suggestions[0];
          setLocalRules([{ dest: first.dest, ports: first.ports, label: first.label }]);
        }
      } catch {
        // ignore suggestion fetch errors
      }
    }
  };

  const toggleProject = (projectId: string) => {
    setSelectedProjectIds((prev) =>
      prev.includes(projectId) ? prev.filter((id) => id !== projectId) : [...prev, projectId],
    );
  };

  const needsTrifecta = publicNet && selectedProjectIds.length > 0;

  const previewAssistant: AssistantDto = useMemo(
    () => ({
      id: 'preview',
      name: name.trim() || 'Assistant',
      rootPath: '',
      conversationId: null,
      enabled: true,
      archived: false,
      isolation: {
        network: { public: publicNet, private: privateNet, localRules },
        masks: [],
        enabled: true,
        idleResetMinutes: 60,
        defaultProfileId: selectedCapabilityId || FALLBACK_CAPABILITY_PROFILE_ID,
      },
      grants: selectedProjectIds.map((pid) => {
        const proj = readableProjects.find((p) => p.id === pid);
        return {
          id: pid,
          targetProjectId: pid,
          targetName: proj?.name ?? pid,
          createdAt: 0,
        };
      }),
      conversationCount: 0,
      status: 'ready',
    }),
    [name, publicNet, privateNet, localRules, selectedCapabilityId, selectedProjectIds, readableProjects],
  );

  const selectedCap = capabilityProfiles.find((p) => p.id === selectedCapabilityId);
  const adapterLabel = supported.find((a) => a.ready)?.label
    ?? supported[0]?.label
    ?? 'isolated-capable agents';
  const reachLines = useMemo(
    () => summariseReach(
      previewAssistant,
      { plugins: selectedCap?.plugins === '*' ? ['*'] : selectedCap?.plugins },
      adapterLabel,
    ),
    [previewAssistant, selectedCap, adapterLabel],
  );

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) {
      setError('Name is required.');
      return;
    }
    if (needsTrifecta && trifectaConfirm.trim() !== ASSISTANT_TRIFECTA_CONFIRM) {
      setError(`Type "${ASSISTANT_TRIFECTA_CONFIRM}" to allow public internet with readable projects.`);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const created = await createAssistant({
        name: trimmed,
        isolation: {
          network: { public: publicNet, private: privateNet, localRules },
          masks: [],
          defaultProfileId: selectedCapabilityId || FALLBACK_CAPABILITY_PROFILE_ID,
        },
        ...(needsTrifecta ? { confirm: trifectaConfirm.trim() } : {}),
      });
      let grantError: string | undefined;
      if (selectedProjectIds.length > 0) {
        try {
          await putAssistantGrants(created.id, {
            targetProjectIds: selectedProjectIds,
            ...(needsTrifecta ? { confirm: trifectaConfirm.trim() } : {}),
          });
        } catch (grantErr) {
          grantError = `Created, but readable projects were not granted${
            grantErr instanceof Error ? `: ${grantErr.message}` : ''
          }. Edit grants in Settings.`;
        }
      }
      onCreated(created, grantError ? { grantError } : undefined);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create Private Assistant');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title="New Private Assistant" onClose={onClose}>
      <form onSubmit={handleSubmit} className="pa-modal-form">
        <div className="modal-field">
          <label className="modal-label" htmlFor="new-pa-name">
            Name
          </label>
          <input
            id="new-pa-name"
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g. Research, Taxes, Home Ops"
            className="modal-input"
            autoFocus
          />
        </div>

        <div className="modal-field">
          <label className="modal-label" htmlFor="new-pa-cap">
            Capability profile
          </label>
          <select
            id="new-pa-cap"
            value={selectedCapabilityId}
            onChange={(e) => setSelectedCapabilityId(e.target.value)}
            className="modal-input"
          >
            {capabilityProfiles.map((p) => (
              <option key={p.id} value={p.id}>
                {p.label}
              </option>
            ))}
          </select>
        </div>

        <div className="modal-field">
          <div className="modal-label">Agents</div>
          <ul className="pa-agent-list">
            {supported.map((a) => (
              <li key={a.agentType} className={a.ready ? '' : 'is-muted'}>
                {a.label}
                {!a.ready && a.reason ? ` (${a.reason})` : ''}
                {a.agentType === 'pi' && !global.allowBypassOnly ? ' (bypass-only disabled)' : ''}
              </li>
            ))}
            {unsupported.map((a) => (
              <li key={a.agentType} className="is-muted">
                {a.agentType}: {a.reason}
              </li>
            ))}
          </ul>
        </div>

        <div className="pa-reach-section">
          <div className="modal-label">Reach</div>

          <label className="pa-checkbox-row">
            <input
              type="checkbox"
              checked={publicNet}
              onChange={(e) => setPublicNet(e.target.checked)}
            />
            <span>
              <span className="pa-checkbox-title">Public internet</span>
              <span className="modal-hint" style={{ display: 'block' }}>
                Allow outbound HTTP/HTTPS (ports 80/443). Off by default.
              </span>
            </span>
          </label>

          <label className="pa-checkbox-row">
            <input
              type="checkbox"
              checked={privateNet}
              onChange={(e) => void handleTogglePrivate(e.target.checked)}
            />
            <span>
              <span className="pa-checkbox-title">Local network</span>
              <span className="modal-hint" style={{ display: 'block' }}>
                Reaches HTTP services on your LAN but never this computer.
              </span>
            </span>
          </label>

          {readableProjects.length > 0 && (
            <div className="modal-field" style={{ marginTop: 4 }}>
              <div className="modal-label">
                Readable projects (read-only)
              </div>
              <div className="pa-grant-list">
                {readableProjects.map((p) => (
                  <label key={p.id} className="pa-grant-item">
                    <input
                      type="checkbox"
                      checked={selectedProjectIds.includes(p.id)}
                      onChange={() => toggleProject(p.id)}
                    />
                    <span className="pa-grant-name">{p.name}</span>
                  </label>
                ))}
              </div>
            </div>
          )}
        </div>

        {needsTrifecta && (
          <div className="pa-trifecta-box">
            <div className="pa-trifecta-title">
              ⚠ Public internet + readable projects
            </div>
            <div className="modal-hint">
              Type <code>{ASSISTANT_TRIFECTA_CONFIRM}</code> to confirm:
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

        <div className="pa-reach-box">
          <div className="modal-label" style={{ marginBottom: 4 }}>
            This assistant can…
          </div>
          <ul className="pa-reach-list">
            {reachLines.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </div>

        {error && (
          <div className="pa-error-box">
            {error}
          </div>
        )}

        <div className="modal-footer" style={{ justifyContent: onOpenSettings ? 'space-between' : 'flex-end' }}>
          {onOpenSettings && (
            <button
              type="button"
              onClick={() => {
                onClose();
                onOpenSettings();
              }}
              className="modal-btn"
            >
              Advanced…
            </button>
          )}
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <button
              type="button"
              onClick={onClose}
              className="modal-btn"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={busy}
              className="modal-btn primary"
            >
              {busy ? 'Creating…' : 'Create'}
            </button>
          </div>
        </div>
      </form>
    </Modal>
  );
}
