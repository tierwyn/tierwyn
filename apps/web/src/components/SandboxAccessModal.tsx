import { useState, useEffect, useMemo, useRef } from 'react';
import {
  ASSISTANT_TRIFECTA_CONFIRM,
  SUPER_ALWAYS_MASKS,
  type AssistantGrantDto,
  type Project,
  type SuperExposureRow,
} from '@tierwyn/shared';
import {
  api,
  getAssistantGrants,
  getConversationSandbox,
  getSuperExposure,
  getSuperSettings,
  putAssistantGrants,
  type ConversationSandboxResponse,
} from '../api.js';
import { grantableProjects } from '../isolatedChat.js';
import { ConfirmDialog } from './ConfirmDialog.js';
import { Modal } from './Modal.js';

export type { ConversationSandboxResponse };

export interface SandboxAccessModalProps {
  conversationId: string;
  isIsolated: boolean;
  isSuper?: boolean;
  assistantId?: string;
  assistantName?: string;
  superId?: string;
  superName?: string;
  projectName?: string;
  projectRootPath?: string;
  projects?: Project[];
  onGrantsChanged?: () => void;
  onClose: () => void;
  onEditInSettings?: () => void;
}

export interface SandboxProjectGrantsSectionProps {
  projects: readonly Project[];
  grantedIds: ReadonlySet<string>;
  loading?: boolean;
  busy?: boolean;
  error?: string | null;
  onToggleGrant: (project: Project) => void;
  onRequestRevokeAll: () => void;
}

export function SandboxProjectGrantsSection({
  projects,
  grantedIds,
  loading = false,
  busy = false,
  error = null,
  onToggleGrant,
  onRequestRevokeAll,
}: SandboxProjectGrantsSectionProps) {
  const readableProjects = useMemo(() => grantableProjects(projects), [projects]);

  return (
    <div className="pa-sandbox-section pa-sandbox-grants-section">
      <div className="pa-sandbox-grants-header">
        <div className="pa-sandbox-heading">Project access (read-only)</div>
        <button
          type="button"
          className="modal-btn danger pa-sandbox-revoke-btn"
          disabled={busy || loading || grantedIds.size === 0}
          onClick={onRequestRevokeAll}
        >
          Revoke all
        </button>
      </div>

      {error && (
        <div className="pa-error-box">
          {error}
        </div>
      )}

      {loading ? (
        <div className="modal-hint">Loading project grants…</div>
      ) : readableProjects.length === 0 ? (
        <div className="modal-hint">No hub projects available to grant.</div>
      ) : (
        <div className="exposure-table-scroll pa-sandbox-grants-scroll">
          <table className="exposure-table pa-sandbox-grants-table">
            <thead>
              <tr>
                <th>Project</th>
                <th>Access</th>
              </tr>
            </thead>
            <tbody>
              {readableProjects.map((p) => {
                const granted = grantedIds.has(p.id);
                return (
                  <tr key={p.id}>
                    <td className="exposure-table-project">{p.name}</td>
                    <td className="exposure-table-level">
                      <button
                        type="button"
                        className={`modal-btn ${granted ? 'exposure-level-observe' : 'exposure-level-none'}`}
                        disabled={busy}
                        aria-pressed={granted}
                        onClick={() => onToggleGrant(p)}
                      >
                        {granted ? 'Read-only' : 'None'}
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

export function SandboxAccessBody({
  data,
  isIsolated,
  isSuper = false,
  superExposure,
  superExposureLoading = false,
  superMasks,
  projectName,
  projectRootPath,
}: {
  data: ConversationSandboxResponse;
  isIsolated: boolean;
  isSuper?: boolean;
  superExposure?: readonly SuperExposureRow[];
  superExposureLoading?: boolean;
  superMasks?: readonly string[];
  projectName?: string;
  projectRootPath?: string;
}) {
  const iso = data.isolated;
  if (isIsolated && iso) {
    return (
      <div className="pa-sandbox-body">
        <div className="pa-sandbox-section">
          <div className="pa-sandbox-heading">Files</div>
          <div className="pa-sandbox-list">
            {iso.files.map((f, i) => (
              <div key={`${f.mode}-${f.label}-${i}`}>
                <span className={`pa-sandbox-mode is-${f.mode}`}>
                  {f.mode}
                </span>
                {' · '}
                {f.label}
                {f.path ? ` (${f.path})` : ''}
                {f.maskedCount != null && f.maskedCount > 0 && (
                  <span className="pa-sandbox-muted"> · {f.maskedCount} masked</span>
                )}
              </div>
            ))}
          </div>
        </div>

        <div className="pa-sandbox-section">
          <div className="pa-sandbox-heading">Network</div>
          <div className="pa-sandbox-list">
            <div>Public internet: {iso.network.public ? 'On (ports 80/443)' : 'Off'}</div>
            <div>
              Local network:{' '}
              {iso.network.private ? `${iso.network.localRules.length} rule(s)` : 'Off'}
            </div>
            {iso.network.localRules.map((r, i) => (
              <div key={i} className="pa-sandbox-indent pa-sandbox-muted">
                • {r.label ? `${r.label}: ` : ''}
                {r.dest} ({r.ports})
              </div>
            ))}
            {iso.network.modelHosts.length > 0 && (
              <div className="pa-sandbox-muted">
                Model hosts: {iso.network.modelHosts.join(', ')}
              </div>
            )}
            {iso.network.alwaysBlocked.length > 0 && (
              <div className="pa-sandbox-muted">
                Always blocked: {iso.network.alwaysBlocked.join(', ')}
              </div>
            )}
          </div>
        </div>

        <div className="pa-sandbox-section">
          <div className="pa-sandbox-heading">Tools</div>
          <div className="pa-sandbox-list">
            <div>Profile: {iso.tierwyn.profileId}</div>
            <div>
              Plugins:{' '}
              {iso.tierwyn.plugins.length > 0 ? iso.tierwyn.plugins.join(', ') : 'none'}
            </div>
            {iso.tierwyn.webPlugins.length > 0 && (
              <div className="pa-sandbox-warn">
                Web plugins: {iso.tierwyn.webPlugins.join(', ')}
              </div>
            )}
            <div>Memory: {iso.tierwyn.memory ? 'isolated' : 'off'}</div>
            <div>
              Delegation:{' '}
              {iso.tierwyn.delegation
                ? iso.tierwyn.delegation.templateName
                : 'off'}
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (isSuper) {
    const activeGrants = (superExposure ?? []).filter((r) => r.level != null && !r.blocked);
    const masks = Array.from(new Set([...(superMasks ?? []), ...SUPER_ALWAYS_MASKS]));
    return (
      <div className="pa-sandbox-body">
        <div className="pa-sandbox-muted">
          Preset bubblewrap sandbox (read-only observer; managed in Super Agent settings).
        </div>

        <div className="pa-sandbox-section">
          <div className="pa-sandbox-heading">Files</div>
          <div className="pa-sandbox-list">
            <div>
              <span className="pa-sandbox-mode is-rw">rw</span>
              {' · Isolated home & scratch workspace'}
            </div>
            {superExposureLoading ? (
              <div className="pa-sandbox-muted">Loading granted projects…</div>
            ) : superExposure !== undefined ? (
              activeGrants.length > 0 ? (
                activeGrants.map((row) => (
                  <div key={row.projectId}>
                    <span className="pa-sandbox-mode is-ro">ro</span>
                    {' · '}
                    {row.projectName}
                    <span className="pa-sandbox-muted">
                      {' · '}
                      {row.level === 'request' ? 'observe + work requests' : 'observe'}
                      {row.hostName ? ` · ${row.hostName}` : ''}
                    </span>
                  </div>
                ))
              ) : (
                <div className="pa-sandbox-muted">
                  No projects currently granted.
                </div>
              )
            ) : (
              <div>
                <span className="pa-sandbox-mode is-ro">ro</span>
                {' · Granted projects (read-only)'}
              </div>
            )}
            <div>
              <span className="pa-sandbox-mode is-masked">masked</span>
              {' · Sensitive files '}
              <span className="pa-sandbox-muted">
                ({masks.join(', ')})
              </span>
            </div>
            <div>
              <span className="pa-sandbox-mode is-hidden">hidden</span>
              {' · Everything else on the host'}
            </div>
          </div>
        </div>

        <div className="pa-sandbox-section">
          <div className="pa-sandbox-heading">Network</div>
          <div className="pa-sandbox-list">
            <div>Policy: Isolated network namespace (bridge proxy only)</div>
            <div className="pa-sandbox-muted">
              Model API and Tierwyn hub observer endpoints only; public internet and local network blocked.
            </div>
          </div>
        </div>

        <div className="pa-sandbox-section">
          <div className="pa-sandbox-heading">Capabilities</div>
          <div className="pa-sandbox-list">
            <div>Read-only observation across granted projects</div>
            <div className="pa-sandbox-muted">
              Project changes require operator-approved work cards.
            </div>
          </div>
        </div>
      </div>
    );
  }

  const sandboxOn = Boolean(data.resolved?.on);
  const customPaths = data.paths ?? [];

  return (
    <div className="pa-sandbox-body">
      <div className="pa-sandbox-section">
        <div className="pa-sandbox-heading">Sandbox</div>
        <div className="pa-sandbox-list">
          <div>
            Sandbox: {sandboxOn ? `On (${data.resolved?.source ?? 'bwrap'})` : 'Off'}
          </div>
          {data.resolved?.reason && (
            <div className="pa-sandbox-muted">{data.resolved.reason}</div>
          )}
          {sandboxOn && (
            <div className="pa-sandbox-muted">
              Preset bubblewrap sandbox for project conversations.
            </div>
          )}
        </div>
      </div>

      {sandboxOn && (
        <div className="pa-sandbox-section">
          <div className="pa-sandbox-heading">Files</div>
          <div className="pa-sandbox-list">
            <div>
              <span className="pa-sandbox-mode is-rw">rw</span>
              {' · Project directory'}
              {projectName ? `: ${projectName}` : ''}
              {projectRootPath ? ` (${projectRootPath})` : ''}
            </div>
            <div>
              <span className="pa-sandbox-mode is-rw">rw</span>
              {' · Isolated home (tmpfs) & agent tool caches'}
            </div>
            {customPaths.map((p, i) => (
              <div key={`${p.mode}-${p.path}-${i}`}>
                <span className={`pa-sandbox-mode is-${p.mode}`}>{p.mode}</span>
                {' · '}
                {p.path}
                <span className="pa-sandbox-muted"> ({p.from})</span>
                {p.status !== 'ok' && (
                  <span className={p.status === 'denied' ? 'pa-sandbox-warn' : 'pa-sandbox-muted'}>
                    {' · '}
                    {p.status}
                    {p.reason ? `: ${p.reason}` : ''}
                  </span>
                )}
              </div>
            ))}
            <div>
              <span className="pa-sandbox-mode is-ro">ro</span>
              {' · System binaries & libraries'}
            </div>
            <div>
              <span className="pa-sandbox-mode is-hidden">hidden</span>
              {' · Host home secrets (~/.ssh, ~/.gnupg, ~/.git-credentials, ~/.config/tierwyn)'}
            </div>
          </div>
        </div>
      )}

      <div className="pa-sandbox-section">
        <div className="pa-sandbox-heading">Network</div>
        <div className="pa-sandbox-list">
          <div>Network: unrestricted (host network)</div>
        </div>
      </div>
    </div>
  );
}

export function SandboxAccessModal({
  conversationId,
  isIsolated,
  isSuper = false,
  assistantId,
  assistantName,
  superId,
  superName,
  projectName,
  projectRootPath,
  projects: projectsProp,
  onGrantsChanged,
  onClose,
  onEditInSettings,
}: SandboxAccessModalProps) {
  const [data, setData] = useState<ConversationSandboxResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [superExposure, setSuperExposure] = useState<SuperExposureRow[] | undefined>(undefined);
  const [superExposureLoading, setSuperExposureLoading] = useState(false);
  const [superMasks, setSuperMasks] = useState<string[] | undefined>(undefined);

  const [grants, setGrants] = useState<AssistantGrantDto[]>([]);
  const [grantsLoading, setGrantsLoading] = useState(false);
  const [grantsBusy, setGrantsBusy] = useState(false);
  const [grantError, setGrantError] = useState<string | null>(null);
  const [loadedProjects, setLoadedProjects] = useState<Project[]>([]);
  const [pendingTrifecta, setPendingTrifecta] = useState<{ projectId: string; projectName: string } | null>(null);
  const [trifectaInput, setTrifectaInput] = useState('');
  const [trifectaError, setTrifectaError] = useState<string | null>(null);
  const [showRevokeConfirm, setShowRevokeConfirm] = useState(false);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const ac = new AbortController();
    setLoading(true);
    setError(null);
    getConversationSandbox(conversationId, ac.signal)
      .then((res) => {
        setData(res);
        setLoading(false);
      })
      .catch((err) => {
        if (err?.name === 'AbortError') return;
        setError(err instanceof Error ? err.message : 'Failed to load sandbox access');
        setLoading(false);
      });
    return () => ac.abort();
  }, [conversationId]);

  useEffect(() => {
    if (!isIsolated || !assistantId) {
      setGrants([]);
      setGrantsLoading(false);
      setGrantError(null);
      return;
    }
    const ac = new AbortController();
    setGrantsLoading(true);
    setGrantError(null);
    const needProjects = !projectsProp || projectsProp.length === 0;
    Promise.all([
      getAssistantGrants(assistantId, ac.signal),
      needProjects ? api.listProjects() : Promise.resolve(null),
    ])
      .then(([grantRows, fetchedProjects]) => {
        if (ac.signal.aborted) return;
        setGrants(Array.isArray(grantRows) ? grantRows : []);
        if (fetchedProjects) {
          setLoadedProjects(Array.isArray(fetchedProjects) ? fetchedProjects : []);
        }
        setGrantsLoading(false);
      })
      .catch((err) => {
        if (err?.name === 'AbortError') return;
        setGrantError(err instanceof Error ? err.message : 'Failed to load project grants');
        setGrantsLoading(false);
      });
    return () => ac.abort();
  }, [isIsolated, assistantId, projectsProp]);

  useEffect(() => {
    if (!isSuper) {
      setSuperExposure(undefined);
      setSuperMasks(undefined);
      setSuperExposureLoading(false);
      return;
    }
    const ac = new AbortController();
    setSuperExposureLoading(true);
    Promise.all([
      getSuperExposure(superId, ac.signal).catch(() => null),
      getSuperSettings(superId, ac.signal).catch(() => null),
    ]).then(([exposureRes, settingsRes]) => {
      if (ac.signal.aborted) return;
      if (exposureRes) setSuperExposure(exposureRes.rows);
      if (settingsRes?.super?.settings?.masks) setSuperMasks(settingsRes.super.settings.masks);
      setSuperExposureLoading(false);
    });
    return () => ac.abort();
  }, [isSuper, superId]);

  const projects = projectsProp && projectsProp.length > 0 ? projectsProp : loadedProjects;
  const grantedIds = useMemo(
    () => new Set(grants.map((g) => g.targetProjectId)),
    [grants],
  );

  const applyGrants = async (nextIds: string[], confirm?: string): Promise<boolean> => {
    if (!assistantId) return false;
    setGrantsBusy(true);
    setGrantError(null);
    try {
      const updated = await putAssistantGrants(
        assistantId,
        confirm ? { targetProjectIds: nextIds, confirm } : { targetProjectIds: nextIds },
      );
      if (!mountedRef.current) return true;
      setGrants(Array.isArray(updated) ? updated : []);
      onGrantsChanged?.();
      try {
        const refreshed = await getConversationSandbox(conversationId);
        if (mountedRef.current) setData(refreshed);
      } catch {
        // Keep existing sandbox summary if refresh fails transiently.
      }
      return true;
    } catch (err) {
      if (!mountedRef.current) return false;
      const msg = err instanceof Error ? err.message : 'Failed to update project grants';
      if (confirm) {
        setTrifectaError(msg);
      } else {
        setGrantError(msg);
      }
      return false;
    } finally {
      if (mountedRef.current) setGrantsBusy(false);
    }
  };

  const handleToggleGrant = (project: Project) => {
    if (!assistantId || grantsBusy) return;
    const current = grants.map((g) => g.targetProjectId);
    const alreadyGranted = current.includes(project.id);
    if (!alreadyGranted && data?.isolated?.network.public) {
      setTrifectaInput('');
      setTrifectaError(null);
      setPendingTrifecta({ projectId: project.id, projectName: project.name });
      return;
    }
    const nextIds = alreadyGranted
      ? current.filter((id) => id !== project.id)
      : [...current, project.id];
    void applyGrants(nextIds);
  };

  const handleConfirmTrifecta = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pendingTrifecta) return;
    const confirm = trifectaInput.trim();
    if (confirm !== ASSISTANT_TRIFECTA_CONFIRM) {
      setTrifectaError(`Type "${ASSISTANT_TRIFECTA_CONFIRM}" to confirm.`);
      return;
    }
    setTrifectaError(null);
    const current = grants.map((g) => g.targetProjectId);
    const nextIds = current.includes(pendingTrifecta.projectId)
      ? current
      : [...current, pendingTrifecta.projectId];
    const ok = await applyGrants(nextIds, confirm);
    if (ok && mountedRef.current) {
      setPendingTrifecta(null);
      setTrifectaInput('');
    }
  };

  const handleRevokeAllGrants = async () => {
    const ok = await applyGrants([]);
    if (ok && mountedRef.current) setShowRevokeConfirm(false);
  };

  const modalTitle = isIsolated
    ? 'Sandbox access'
    : isSuper
      ? (superName ? `${superName} — Sandbox permissions` : 'Super Agent sandbox permissions')
      : 'Project sandbox permissions';

  const settingsButtonLabel = isIsolated
    ? 'Edit in Settings'
    : isSuper
      ? 'Manage in Settings'
      : 'Sandbox Settings';

  return (
    <>
      <Modal title={modalTitle} onClose={onClose}>
        <div className="pa-modal-form">
          {loading && <div className="modal-hint">Loading…</div>}
          {error && (
            <div className="pa-error-box">
              {error}
            </div>
          )}

          {!loading && !error && data && (
            <>
              <SandboxAccessBody
                data={data}
                isIsolated={isIsolated}
                isSuper={isSuper}
                superExposure={superExposure}
                superExposureLoading={superExposureLoading}
                superMasks={superMasks}
                projectName={projectName}
                projectRootPath={projectRootPath}
              />
              {isIsolated && assistantId && data.isolated && (
                <SandboxProjectGrantsSection
                  projects={projects}
                  grantedIds={grantedIds}
                  loading={grantsLoading}
                  busy={grantsBusy}
                  error={grantError}
                  onToggleGrant={handleToggleGrant}
                  onRequestRevokeAll={() => setShowRevokeConfirm(true)}
                />
              )}
            </>
          )}

          <div className="modal-footer">
            {onEditInSettings && (
              <button
                type="button"
                onClick={() => {
                  onClose();
                  onEditInSettings();
                }}
                className="modal-btn"
              >
                {settingsButtonLabel}
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="modal-btn primary"
            >
              Close
            </button>
          </div>
        </div>
      </Modal>

      {pendingTrifecta && (
        <Modal
          title="Allow public internet with readable projects?"
          onClose={() => {
            if (!grantsBusy) {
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
              Granting read access to {pendingTrifecta.projectName} while Public internet is enabled lets a prompt-injected session exfiltrate project files over HTTP/HTTPS.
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
                disabled={grantsBusy}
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
                disabled={grantsBusy || trifectaInput.trim() !== ASSISTANT_TRIFECTA_CONFIRM}
              >
                {grantsBusy ? 'Saving…' : 'Confirm'}
              </button>
            </div>
          </form>
        </Modal>
      )}

      {showRevokeConfirm && (
        <ConfirmDialog
          title={`Revoke all grants${assistantName ? ` for ${assistantName}` : ''}?`}
          body="This will remove read-only project access from all projects for this Private Assistant."
          confirmLabel={grantsBusy ? 'Revoking…' : 'Revoke all'}
          danger
          busy={grantsBusy}
          onConfirm={() => {
            void handleRevokeAllGrants();
          }}
          onCancel={() => setShowRevokeConfirm(false)}
        />
      )}
    </>
  );
}
