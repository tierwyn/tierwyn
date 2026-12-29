import { useState, useEffect, useMemo, useRef } from 'react';
import {
  SUPER_ALWAYS_MASKS,
  type AssistantGrantDto,
  type Project,
  type SuperExposureRow,
  type SuperLevel,
  hasWebReach,
} from '@tierwyn/shared';
import {
  api,
  deleteSuperGrant,
  getAssistantGrants,
  getConversationSandbox,
  getSuperExposure,
  getSuperSettings,
  putAssistantGrants,
  putSuperGrant,
  type ConversationSandboxResponse,
} from '../api.js';
import { ACCESS_LABELS, assistantRows, coordinatorRow, needsDelegateConfirm } from '../projectAccess.js';
import { DelegateConfirm, ProjectAccessTable } from './ProjectAccessTable.js';
import { TrifectaConfirm } from './TrifectaConfirm.js';
import { freshAssistant, withId } from '../assistantFresh.js';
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
  const rows = useMemo(() => assistantRows(projects, grantedIds), [projects, grantedIds]);

  return (
    <div className="pa-sandbox-section pa-sandbox-grants-section">
      <div className="pa-sandbox-grants-header">
        <div className="pa-sandbox-heading">Project access</div>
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
      ) : rows.length === 0 ? (
        <div className="modal-hint">No hub projects available to grant.</div>
      ) : (
        <div className="exposure-table-scroll pa-sandbox-grants-scroll">
          <ProjectAccessTable
            rows={rows}
            busy={busy}
            onChange={(id) => {
              const project = projects.find((p) => p.id === id);
              if (project) onToggleGrant(project);
            }}
          />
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
                Always reachable: {iso.network.modelHosts.join(', ')}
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
          Preset bubblewrap sandbox (managed in Coordinator settings).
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
                      {ACCESS_LABELS[row.level!]}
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
              Model API and Tierwyn hub Coordinator endpoints only; public internet and local network blocked.
            </div>
          </div>
        </div>

        <div className="pa-sandbox-section">
          <div className="pa-sandbox-heading">Capabilities</div>
          <div className="pa-sandbox-list">
            <div>Reads granted projects; delegates work where access is Read + delegate</div>
            <div className="pa-sandbox-muted">
              The Coordinator never edits files itself. Work starts from work cards, approved by you unless automatic approval is on.
            </div>
          </div>
        </div>
      </div>
    );
  }

  const sandboxOn = Boolean(data.resolved?.on);
  const customPaths = data.paths ?? [];
  const custom = data.custom;

  return (
    <div className="pa-sandbox-body">
      <div className="pa-sandbox-section">
        <div className="pa-sandbox-heading">Sandbox</div>
        <div className="pa-sandbox-list">
          <div>
            Sandbox: {sandboxOn ? `${custom ? 'Custom' : 'On'} (${data.resolved?.source ?? 'bwrap'})` : 'Off'}
          </div>
          {data.resolved?.reason && (
            <div className="pa-sandbox-muted">{data.resolved.reason}</div>
          )}
          {sandboxOn && (
            <div className="pa-sandbox-muted">
              {custom
                ? 'Custom bubblewrap sandbox for project conversations.'
                : 'Preset bubblewrap sandbox for project conversations.'}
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
            {custom && (
              custom.invalid ? (
                <div className="pa-sandbox-warn">
                  Custom sandbox configuration is missing or invalid. Re-save the project sandbox settings.
                </div>
              ) : (
                <>
                  <div>
                    <span className="pa-sandbox-mode is-masked">masked</span>
                    {' · Project masks: '}
                    {custom.config?.masks.length ? (
                      <>
                        <span style={{ display: 'inline-flex', flexWrap: 'wrap', gap: 4, verticalAlign: 'middle' }}>
                          {custom.config.masks.map((m) => (
                            <code key={m} style={{ fontSize: 12, padding: '1px 6px', borderRadius: 4, border: '1px solid var(--border)', background: 'var(--surface-2)' }}>{m}</code>
                          ))}
                        </span>
                        <span className="pa-sandbox-muted">
                          {' · '}
                          {custom.countUnavailable
                            ? 'Count unavailable'
                            : `${custom.maskedCount} masked`}
                        </span>
                      </>
                    ) : (
                      <span className="pa-sandbox-muted">none</span>
                    )}
                  </div>
                  {custom.limitError && (
                    <div className="pa-sandbox-warn">{custom.limitError}</div>
                  )}
                  {custom.trackedMatches.length > 0 && (
                    <div className="pa-sandbox-warn">
                      Tracked git files matched: {custom.trackedMatches.join(', ')}
                    </div>
                  )}
                </>
              )
            )}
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
          {sandboxOn && custom?.config?.networkMode === 'controlled' ? (
            <>
              <div>
                Public internet:{' '}
                {custom.config.network.public ? 'On (ports 80/443)' : 'Off'}
              </div>
              {!custom.config.network.public && (
                <div>
                  {custom.remoteHostName ? 'Hub plugins & MCP: ' : 'Hub plugins: '}
                  {custom.config.hubPlugins ? (
                    <span className="pa-sandbox-warn">Allowed (opt-in)</span>
                  ) : (
                    'Blocked'
                  )}
                </div>
              )}
              {(custom.config.network.allowHosts?.length ?? 0) > 0 && (
                <div>
                  Allowed sites:{' '}
                  <span style={{ display: 'inline-flex', flexWrap: 'wrap', gap: 4, verticalAlign: 'middle' }}>
                    {custom.config.network.allowHosts!.map((h) => (
                      <code key={h} style={{ fontSize: 12, padding: '1px 6px', borderRadius: 4, border: '1px solid var(--border)', background: 'var(--surface-2)' }}>{h}</code>
                    ))}
                  </span>
                </div>
              )}
              <div>
                Local network:{' '}
                {custom.config.network.private
                  ? `${custom.config.network.localRules.length} rule(s)`
                  : 'Off'}
              </div>
              {custom.config.network.private && custom.config.network.localRules.map((r, i) => (
                <div key={i} className="pa-sandbox-indent pa-sandbox-muted">
                  • {r.label ? `${r.label}: ` : ''}
                  <code style={{ fontSize: 12 }}>{r.dest}</code> ({r.ports})
                </div>
              ))}
              <div>
                Always reachable:{' '}
                {custom.modelHosts?.length ? (
                  <span className="pa-sandbox-muted">{custom.modelHosts.join(', ')}</span>
                ) : (
                  <span className="pa-sandbox-muted">(none known for this agent)</span>
                )}
              </div>
              {custom.remoteHostName && (
                <div className="pa-sandbox-muted">
                  Provider hosts set through environment variables on {custom.remoteHostName} are not listed here.
                </div>
              )}
              <div className="pa-sandbox-muted">
                Local rules cover HTTP and HTTPS clients only (no ICMP/ping).
              </div>
            </>
          ) : sandboxOn && custom?.invalid ? (
            <div className="pa-sandbox-warn">Network: unknown. Chats will not start until the settings are saved again.</div>
          ) : (
            <div>Network: unrestricted (host network)</div>
          )}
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
  const [superAutoApprove, setSuperAutoApprove] = useState(false);
  const [pendingDelegate, setPendingDelegate] = useState<string | null>(null);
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
      setSuperAutoApprove(settingsRes?.super?.settings?.autoApproveWorkRequests === true);
      setSuperExposureLoading(false);
    });
    return () => ac.abort();
  }, [isSuper, superId]);

  const projects = projectsProp && projectsProp.length > 0 ? projectsProp : loadedProjects;
  const grantedIds = useMemo(
    () => new Set(grants.map((g) => g.targetProjectId)),
    [grants],
  );

  const applyGrants = async (change: (ids: string[]) => string[], confirm?: string): Promise<boolean> => {
    if (!assistantId) return false;
    setGrantsBusy(true);
    setGrantError(null);
    try {
      const fresh = await freshAssistant(assistantId);
      const nextIds = change(fresh.grants.map((g) => g.targetProjectId));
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

  const applySuperLevel = async (projectId: string, level: SuperLevel | null) => {
    if (!superId) return;
    setGrantsBusy(true);
    setGrantError(null);
    try {
      if (level) await putSuperGrant(projectId, level, superId);
      else await deleteSuperGrant(projectId, superId);
      const { rows } = await getSuperExposure(superId);
      if (mountedRef.current) setSuperExposure(rows);
      onGrantsChanged?.();
    } catch (err) {
      if (mountedRef.current) setGrantError(err instanceof Error ? err.message : 'Failed to update access');
    } finally {
      if (mountedRef.current) setGrantsBusy(false);
    }
  };

  const handleSuperChange = (projectId: string, level: SuperLevel | null) => {
    const prev = superExposure?.find((r) => r.projectId === projectId)?.level ?? null;
    if (needsDelegateConfirm(level, prev, superAutoApprove)) setPendingDelegate(projectId);
    else void applySuperLevel(projectId, level);
  };

  const handleToggleGrant = (project: Project) => {
    if (!assistantId || grantsBusy) return;
    const current = grants.map((g) => g.targetProjectId);
    const alreadyGranted = current.includes(project.id);
    if (!alreadyGranted && hasWebReach(data?.isolated?.network)) {
      setTrifectaError(null);
      setPendingTrifecta({ projectId: project.id, projectName: project.name });
      return;
    }
    void applyGrants((ids) => withId(ids, project.id, !alreadyGranted));
  };

  const handleConfirmTrifecta = async (confirm: string) => {
    if (!pendingTrifecta) return;
    setTrifectaError(null);
    const { projectId } = pendingTrifecta;
    const ok = await applyGrants((ids) => withId(ids, projectId, true), confirm);
    if (ok && mountedRef.current) setPendingTrifecta(null);
  };

  const handleRevokeAllGrants = async () => {
    const ok = await applyGrants(() => []);
    if (ok && mountedRef.current) setShowRevokeConfirm(false);
  };

  const modalTitle = isIsolated
    ? 'Sandbox access'
    : isSuper
      ? (superName ? `${superName} — Sandbox permissions` : 'Coordinator sandbox permissions')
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
              {isSuper && superId && superExposure && (
                <div className="pa-sandbox-section">
                  <div className="pa-sandbox-heading">Project access</div>
                  {grantError && <div className="pa-error-box">{grantError}</div>}
                  <div className="exposure-table-scroll pa-sandbox-grants-scroll">
                    <ProjectAccessTable
                      rows={superExposure.map(coordinatorRow)}
                      busy={grantsBusy}
                      onChange={handleSuperChange}
                    />
                  </div>
                </div>
              )}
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
        <TrifectaConfirm
          projectName={pendingTrifecta.projectName}
          busy={grantsBusy}
          error={trifectaError}
          onConfirm={(phrase) => { void handleConfirmTrifecta(phrase); }}
          onCancel={() => {
            setPendingTrifecta(null);
            setTrifectaError(null);
          }}
        />
      )}

      {pendingDelegate && (
        <DelegateConfirm
          name={superName ?? 'This Coordinator'}
          onConfirm={() => {
            void applySuperLevel(pendingDelegate, 'request');
            setPendingDelegate(null);
          }}
          onCancel={() => setPendingDelegate(null)}
        />
      )}

      {showRevokeConfirm && (
        <ConfirmDialog
          title={`Revoke all grants${assistantName ? ` for ${assistantName}` : ''}?`}
          body="This will remove read-only project access from all projects for this Assistant."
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
