import { useEffect, useState, type FormEvent } from 'react';
import {
  addsPluginBypass,
  addsWholeLanRule,
  checkMaskLimits,
  COMMON_SECRET_MASKS,
  defaultProjectSandboxConfig,
  PROJECT_PLUGINS_CONFIRM,
  PROJECT_WHOLE_LAN_CONFIRM,
  type AgentSearchScopeSetting,
  type Project,
  type ProjectSandboxConfig,
  type ProjectSandboxSetting,
  type RemoteHostView,
  type SandboxPath,
  type SandboxSettings,
  type UpdateProjectRequest,
} from '@tierwyn/shared';
import { api, previewProjectSandboxMasks, testProjectNetwork, type ProjectSandboxMaskPreview } from '../api.js';
import { MAX_PROJECT_NAME_LENGTH, splitProjectEdit, moveErrorMessage, customConfigUnreadable, customDraft } from '../projectEdit.js';
import {
  customNetworkDisabledReason,
  customSandboxDisabledReason,
  PROJECT_MASK_PLACEHOLDER,
  projectSandboxInheritLabel,
} from '../sandboxControl.js';
import { ProjectNetworkSection } from './ProjectNetworkSection.js';
import { TrifectaConfirm } from './TrifectaConfirm.js';
import { ProjectAgentAccess } from './ProjectAgentAccess.js';
import { SandboxPathList } from './SandboxPathList.js';
import { SelectDropdown, type SelectDropdownOption } from './SelectDropdown.js';

interface Props {
  project: Project;
  remoteHost?: RemoteHostView;
  onClose: () => void;
  onSaved: (updated: Project) => void;
  onOpenSandboxSettings?: () => void;
}

interface ConfirmMoveState {
  from: string;
  to: string;
  newRootPath: string;
  patch: UpdateProjectRequest | null;
}

interface RepointOfferState {
  newRootPath: string;
  patch: UpdateProjectRequest | null;
}

export function EditProjectModal({ project, remoteHost, onClose, onSaved, onOpenSandboxSettings }: Props) {
  const [name, setName] = useState(project.name);
  const [rootPath, setRootPath] = useState(project.rootPath);
  const [trustRepoConfig, setTrustRepoConfig] = useState(project.trustRepoConfig ?? false);
  const [sandbox, setSandbox] = useState<ProjectSandboxSetting | null>(project.sandbox ?? null);
  const [sandboxPaths, setSandboxPaths] = useState<SandboxPath[]>(project.sandboxPaths ?? []);
  const [sandboxCustom, setSandboxCustom] = useState<ProjectSandboxConfig>(
    () => project.sandboxCustom ?? defaultProjectSandboxConfig(),
  );
  const [customEdited, setCustomEdited] = useState(false);
  const [confirming, setConfirming] = useState<'lan' | 'plugins' | null>(null);
  const [acceptedLanConfirm, setAcceptedLanConfirm] = useState<string | undefined>(undefined);
  const [acceptedPluginsConfirm, setAcceptedPluginsConfirm] = useState<string | undefined>(undefined);
  const clearConfirms = () => {
    setAcceptedLanConfirm(undefined);
    setAcceptedPluginsConfirm(undefined);
  };
  const editCustom: typeof setSandboxCustom = (next) => {
    setCustomEdited(true);
    clearConfirms();
    setSandboxCustom(next);
  };
  const [newMask, setNewMask] = useState('');
  const [maskPreview, setMaskPreview] = useState<ProjectSandboxMaskPreview | null>(null);
  const [sandboxSettings, setSandboxSettings] = useState<SandboxSettings | null>(null);
  const [agentSearchScope, setAgentSearchScope] = useState<AgentSearchScopeSetting | null>(project.agentSearchScope ?? null);
  const [globalSearchScope, setGlobalSearchScope] = useState<AgentSearchScopeSetting | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [confirmMove, setConfirmMove] = useState<ConfirmMoveState | null>(null);
  const [repointOffer, setRepointOffer] = useState<RepointOfferState | null>(null);
  const [repairWarning, setRepairWarning] = useState<string | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !confirming) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, confirming]);

  useEffect(() => {
    let cancelled = false;
    api.getSandboxSettings()
      .then((s) => { if (!cancelled) setSandboxSettings(s); })
      .catch(() => { /* inherit label falls back to global off */ });
    api.getGeneral()
      .then((g) => { if (!cancelled) setGlobalSearchScope(g.agentSearchScope ?? 'project'); })
      .catch(() => { /* inherit label falls back to This project */ });
    return () => { cancelled = true; };
  }, []);

  const customDisabledReason = customSandboxDisabledReason(project.remoteHostId, remoteHost?.hello);
  const customNetDisabledReason = customNetworkDisabledReason(project.remoteHostId, remoteHost?.hello);
  const remoteHostOffline = Boolean(project.remoteHostId && remoteHost?.state !== 'connected');

  useEffect(() => {
    if (sandbox !== 'custom' || customDisabledReason || remoteHostOffline) {
      setMaskPreview(null);
      return;
    }
    if (sandboxCustom.masks.length === 0) {
      setMaskPreview({ maskedCount: 0, maskedFilesCount: 0, maskedDirsCount: 0, trackedMatches: [] });
      return;
    }
    const ac = new AbortController();
    previewProjectSandboxMasks(project.id, sandboxCustom.masks, ac.signal)
      .then((res) => { if (!ac.signal.aborted) setMaskPreview(res); })
      .catch(() => { /* best-effort preview */ });
    return () => ac.abort();
  }, [project.id, sandbox, sandboxCustom.masks, customDisabledReason, remoteHostOffline]);

  const handleAddMask = () => {
    const trimmed = newMask.trim();
    if (!trimmed) return;
    if (!sandboxCustom.masks.includes(trimmed)) {
      editCustom((prev) => ({ ...prev, masks: [...prev.masks, trimmed] }));
    }
    setNewMask('');
  };

  const handleRemoveMask = (mask: string) => {
    editCustom((prev) => ({ ...prev, masks: prev.masks.filter((m) => m !== mask) }));
  };

  const missingCommonMasks = COMMON_SECRET_MASKS.filter((m) => !sandboxCustom.masks.includes(m));
  const commonMasksLimitErr = missingCommonMasks.length > 0
    ? checkMaskLimits([...sandboxCustom.masks, ...missingCommonMasks])
    : null;
  const handleAddCommonMasks = () => {
    if (missingCommonMasks.length === 0 || commonMasksLimitErr) return;
    editCustom((prev) => ({
      ...prev,
      masks: [...prev.masks, ...COMMON_SECRET_MASKS.filter((m) => !prev.masks.includes(m))],
    }));
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    void save();
  };

  const save = async (extra?: { confirm?: string; confirmPlugins?: string }) => {
    setError(null);
    setRepointOffer(null);
    setRepairWarning(null);

    const result = splitProjectEdit(project, {
      name,
      rootPath,
      trustRepoConfig,
      sandbox,
      sandboxPaths,
      sandboxCustom: customDraft(project, sandbox, sandboxCustom, customEdited),
      agentSearchScope,
    });
    if (!result.ok) { setError(result.error); return; }
    if (!result.patch && !result.newRootPath) { onClose(); return; }
    const lanPhrase = extra?.confirm ?? acceptedLanConfirm;
    const pluginsPhrase = extra?.confirmPlugins ?? acceptedPluginsConfirm;
    if (result.patch?.sandboxCustom && addsWholeLanRule(result.patch.sandboxCustom, project.sandboxCustom)) {
      if (!lanPhrase) { setConfirming('lan'); return; }
      result.patch.confirm = lanPhrase;
    }
    if (result.patch?.sandboxCustom && addsPluginBypass(result.patch.sandboxCustom, project.sandboxCustom)) {
      if (!pluginsPhrase) { setConfirming('plugins'); return; }
      result.patch.confirmPlugins = pluginsPhrase;
    }
    setConfirming(null);

    setSaving(true);
    try {
      if (!result.newRootPath) {
        // Name-only or non-path patch
        const updated = await api.updateProject(project.id, result.patch!);
        onSaved(updated);
        onClose();
        return;
      }

      // Preflight dryRun
      const pre = await api.moveProject(project.id, { rootPath: result.newRootPath, dryRun: true });
      if (pre.ok) {
        setConfirmMove({
          from: pre.body.from,
          to: pre.body.to,
          newRootPath: result.newRootPath,
          patch: result.patch,
        });
      } else {
        if (pre.code === 'exists' && !project.remoteHostId) {
          setRepointOffer({
            newRootPath: result.newRootPath,
            patch: result.patch,
          });
          setError('Something already exists at the new path.');
        } else if (pre.code === 'agents_active') {
          const list = pre.conversations?.map((c) => c.title).join(', ') ?? '';
          setError(list ? `Agents are working in this project (${list}). Stop them, then try again.` : 'Agents are working in this project. Stop them, then try again.');
        } else {
          setError(moveErrorMessage(pre.code, pre.error));
        }
      }
    } catch (err) {
      clearConfirms();
      setError(`Operation failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSaving(false);
    }
  };

  const executeMove = async () => {
    if (!confirmMove) return;
    setSaving(true);
    setError(null);
    try {
      const real = await api.moveProject(project.id, { rootPath: confirmMove.newRootPath });
      if (!real.ok) {
        setError(moveErrorMessage(real.code, real.error));
        return;
      }
      let finalProject = real.body.project;
      if (confirmMove.patch) {
        try {
          finalProject = await api.updateProject(project.id, confirmMove.patch);
        } catch (patchErr) {
          setError(`Folder moved, but name update failed: ${patchErr instanceof Error ? patchErr.message : String(patchErr)}`);
        }
      }
      onSaved(finalProject);
      if (real.body.repairWarning) {
        setRepairWarning(real.body.repairWarning);
      } else {
        onClose();
      }
    } catch (err) {
      setError(`Move failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSaving(false);
    }
  };

  const executeRepoint = async () => {
    if (!repointOffer) return;
    setSaving(true);
    setError(null);
    try {
      const patch: UpdateProjectRequest = {
        rootPath: repointOffer.newRootPath,
        ...(repointOffer.patch ?? {}),
      };
      const updated = await api.updateProject(project.id, patch);
      onSaved(updated);
      onClose();
    } catch (err) {
      setError(`Point project failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSaving(false);
    }
  };

  const pathTrimmed = rootPath.trim();
  const pathInvalid = pathTrimmed.length > 0 && !pathTrimmed.startsWith('/');

  const SANDBOX_OPTIONS: SelectDropdownOption<string>[] = [
    { value: '', label: projectSandboxInheritLabel(sandboxSettings?.global === true, sandboxSettings?.defaults.length ?? 0) },
    { value: 'on', label: 'On' },
    { value: 'off', label: 'Off' },
    {
      value: 'custom',
      label: 'Custom',
      ...(customDisabledReason
        ? { disabled: true, description: customDisabledReason }
        : project.remoteHostId
          ? { description: 'Hide secret files inside this project' }
          : { description: 'Hide secret files and control network access' }),
    },
  ];
  const SEARCH_LABEL: Record<AgentSearchScopeSetting, string> = {
    off: 'Off',
    project: 'This project',
    all: 'All projects',
  };
  const SEARCH_OPTIONS: SelectDropdownOption<string>[] = [
    { value: '', label: `Inherit (${SEARCH_LABEL[globalSearchScope ?? 'project']})` },
    { value: 'off', label: 'Off' },
    { value: 'project', label: 'This project' },
    { value: 'all', label: 'All projects' },
  ];
  return (
    <div className="modal-overlay" onClick={onClose}>
      <form
        className="modal-content modal-content--roomy"
        onSubmit={submit}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">Edit Project</div>
        <div className="modal-body">
          {confirmMove ? (
            <div className="modal-confirm-move" style={{ padding: '8px 0' }}>
              <div style={{ fontWeight: 600, marginBottom: 8 }}>Move folder</div>
              <div style={{ fontFamily: 'monospace', fontSize: '0.9em', wordBreak: 'break-all', lineHeight: 1.5 }}>
                {confirmMove.from}
                <br />
                → {confirmMove.to}
              </div>
              <div style={{ marginTop: 12, fontSize: '0.9em', opacity: 0.85, lineHeight: 1.4 }}>
                All contents move with it. Existing conversations may lose native agent resume and continue from the transcript.
              </div>
              {repairWarning && (
                <div className="warning" style={{ color: 'var(--color-warning, var(--c-amber-500))', marginTop: 12, fontSize: '0.9em' }}>
                  {repairWarning}
                </div>
              )}
            </div>
          ) : (
            <>
              <div className="modal-field">
                <label className="modal-label">Name</label>
                <input
                  type="text"
                  className="modal-input"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  maxLength={MAX_PROJECT_NAME_LENGTH}
                  required
                  autoFocus
                />
              </div>
              <div className="modal-field">
                <label className="modal-label">Working directory</label>
                <input
                  type="text"
                  className="modal-input"
                  value={rootPath}
                  onChange={(e) => setRootPath(e.target.value)}
                  placeholder="/absolute/path/to/project"
                  required
                />
                {pathInvalid && (
                  <div className="modal-field-error">Path must be absolute (start with /)</div>
                )}
                <div className="modal-hint" style={{ opacity: 0.7, fontStyle: 'italic', marginTop: 4 }}>
                  Changing this moves the project folder to the new path. Not allowed while agents are working in this project.
                </div>
              </div>
              <div className="modal-field" style={{ marginTop: 16, paddingTop: 14, borderTop: '1px solid var(--border)' }}>
                <div
                  className="modal-field-row"
                  style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}
                >
                  <span className="modal-label" style={{ margin: 0 }}>Trust repository configuration</span>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={trustRepoConfig}
                    aria-label="Trust repository configuration"
                    className={`toggle-switch${trustRepoConfig ? ' on' : ''}`}
                    style={{ flexShrink: 0 }}
                    onClick={() => setTrustRepoConfig((v) => !v)}
                  >
                    <span className="toggle-knob" />
                  </button>
                </div>
                <span className="modal-hint" style={{ display: 'block', marginTop: 4 }}>
                  Allows agents to execute repo-level config (.claude/settings.json hooks, .mcp.json, .cursor/mcp.json, OpenCode plugins). Leave disabled for untrusted repositories. When disabled, Grok Build is refused, and Claude Code ignores project CLAUDE.md, .mcp.json, and repo hooks.
                </span>
              </div>
              <div className="modal-field" style={{ marginTop: 12 }}>
                <span className="modal-label">Agent sandbox</span>
                <SelectDropdown<string>
                  options={SANDBOX_OPTIONS}
                  value={sandbox ?? ''}
                  onChange={(v) => {
                    setSandbox(v === '' ? null : (v as ProjectSandboxSetting));
                  }}
                  placement="bottom"
                  showDescriptions
                />
                <div className="modal-hint" style={{ opacity: 0.7, fontStyle: 'italic', marginTop: 4 }}>
                  Runs agents in a bubblewrap sandbox (own CLI config, project dir and caches only). Conversations can override. Takes effect on the next agent process.
                  {onOpenSandboxSettings && (
                    <>
                      {' '}
                      <button type="button" className="sandbox-inline-link" onClick={onOpenSandboxSettings}>
                        Open Sandbox settings
                      </button>
                    </>
                  )}
                </div>
                {customDisabledReason && (
                  <div className="modal-hint" style={{ marginTop: 4 }}>
                    {customDisabledReason}.
                  </div>
                )}
                {sandbox !== 'custom' && project.sandboxCustom && (
                  <div className="modal-hint" style={{ marginTop: 4 }}>
                    Saved custom sandbox rules are kept and will resume if you switch back to Custom.
                  </div>
                )}
                {sandbox === 'custom' && customConfigUnreadable(project) && (
                  <div className="warning" role="alert" style={{ color: 'var(--color-warning, var(--c-amber-500))', marginTop: 6, fontSize: '0.88em' }}>
                    The saved custom rules could not be read, so sessions will not start. The settings below are defaults (no masks, host network) and are saved only if you change them.
                  </div>
                )}
                {sandbox === 'custom' && customNetDisabledReason && (
                  <div className="modal-hint" style={{ marginTop: 8 }}>
                    {customNetDisabledReason}.
                    {sandboxCustom.networkMode === 'controlled' && (
                      <>
                        {' '}
                        <button
                          type="button"
                          className="modal-btn"
                          style={{ padding: '2px 8px', fontSize: '0.85em' }}
                          disabled={saving}
                          onClick={() => editCustom({ ...sandboxCustom, networkMode: 'host' })}
                        >
                          Turn off controlled network
                        </button>
                      </>
                    )}
                  </div>
                )}
                {sandbox === 'custom' && !customNetDisabledReason && (
                  <ProjectNetworkSection
                    config={sandboxCustom}
                    onChange={editCustom}
                    disabled={saving}
                    hasRwPaths={sandboxPaths.some((p) => p.mode === 'rw')}
                    hostName={project.remoteHostId ? (remoteHost?.name ?? 'this remote host') : undefined}
                    onTest={(target) => testProjectNetwork(project.id, {
                      ...target,
                      // Half-typed rows would fail validation and hide the answer.
                      network: {
                        ...sandboxCustom.network,
                        localRules: sandboxCustom.network.localRules.filter((r) => r.dest.trim()),
                      },
                    })}
                  />
                )}
                {sandbox === 'custom' && (
                  <div className="super-agent-masks-block" style={{ marginTop: 10 }}>
                    <div className="modal-label">Hidden files inside project (masks)</div>
                    <div className="modal-hint">
                      Matched files return Permission denied and cannot be overwritten; matched folders appear empty. Example files (*.example, *.sample, *.template) and .git/ are never masked.
                    </div>
                    {sandboxCustom.masks.length > 0 && (
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 6 }}>
                        {sandboxCustom.masks.map((m, idx) => (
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
                              disabled={saving}
                              onClick={() => handleRemoveMask(m)}
                            >
                              Remove
                            </button>
                          </div>
                        ))}
                      </div>
                    )}
                    <div className="rh-add" style={{ marginTop: 6 }}>
                      <input
                        type="text"
                        className="modal-input"
                        placeholder={PROJECT_MASK_PLACEHOLDER}
                        value={newMask}
                        disabled={saving}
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
                        disabled={saving || !newMask.trim()}
                        onClick={handleAddMask}
                      >
                        Add
                      </button>
                      <button
                        type="button"
                        className="modal-btn"
                        disabled={saving || missingCommonMasks.length === 0 || !!commonMasksLimitErr}
                        title={commonMasksLimitErr?.error ?? (missingCommonMasks.length === 0 ? 'All common secret masks are already present' : 'Add common secret masks (.env, keys, secrets/)')}
                        onClick={handleAddCommonMasks}
                      >
                        Add common secret masks
                      </button>
                    </div>
                    {commonMasksLimitErr && (
                      <div className="modal-hint" style={{ marginTop: 4 }}>
                        Cannot add common secret masks: {commonMasksLimitErr.error}
                      </div>
                    )}
                    {remoteHostOffline && sandboxCustom.masks.length > 0 && (
                      <div className="modal-hint" style={{ marginTop: 6 }}>
                        Preview unavailable while the host is offline.
                      </div>
                    )}
                    {maskPreview && sandboxCustom.masks.length > 0 && !maskPreview.limitError && (
                      <div className="modal-hint" style={{ marginTop: 6 }}>
                        Currently matches {maskPreview.maskedCount} {maskPreview.maskedCount === 1 ? 'entry' : 'entries'} ({maskPreview.maskedFilesCount} {maskPreview.maskedFilesCount === 1 ? 'file' : 'files'}, {maskPreview.maskedDirsCount} {maskPreview.maskedDirsCount === 1 ? 'folder' : 'folders'}).
                      </div>
                    )}
                    {maskPreview?.limitError && (
                      <div className="warning" style={{ color: 'var(--color-warning, var(--c-amber-500))', marginTop: 6, fontSize: '0.88em' }}>
                        {maskPreview.limitError}
                      </div>
                    )}
                    {maskPreview && maskPreview.trackedMatches.length > 0 && (
                      <div className="warning" style={{ color: 'var(--color-warning, var(--c-amber-500))', marginTop: 6, fontSize: '0.88em', lineHeight: 1.4 }}>
                        Warning: {maskPreview.trackedMatches.length} git-tracked {maskPreview.trackedMatches.length === 1 ? 'file matches' : 'files match'} these masks ({maskPreview.trackedMatches.slice(0, 10).join(', ')}{maskPreview.trackedMatches.length > 10 ? `, +${maskPreview.trackedMatches.length - 10} more` : ''}). Masked tracked files cause <code>git add</code> / <code>git commit</code> to fail, and masking a tracked folder causes <code>git add -A</code> to stage deletions.
                      </div>
                    )}
                  </div>
                )}
              </div>
              <div className="modal-field" style={{ marginTop: 16, paddingTop: 14, borderTop: '1px solid var(--border)' }}>
                <span className="modal-label">Agent history search</span>
                <SelectDropdown<string>
                  options={SEARCH_OPTIONS}
                  value={agentSearchScope ?? ''}
                  onChange={(v) => {
                    setAgentSearchScope(v === '' ? null : (v as AgentSearchScopeSetting));
                  }}
                  placement="bottom"
                />
                <div className="modal-hint" style={{ opacity: 0.7, fontStyle: 'italic', marginTop: 4 }}>
                  Lets agents search past conversations. &quot;All projects&quot; never applies while the agent is sandboxed or on a remote host — it is capped to this project. Takes effect on the agent's next search; the preamble updates next turn.
                </div>
              </div>
              <div className="modal-field" style={{ marginTop: 14 }}>
                <span className="modal-label">Project custom paths</span>
                <SandboxPathList
                  paths={sandboxPaths}
                  onChange={setSandboxPaths}
                  note="Merged with host-level custom paths for the host this project runs on."
                />
              </div>
              {repointOffer && (
                <div style={{ marginTop: 8, padding: 10, background: 'var(--bg-subtle, var(--c-white-a05))', borderRadius: 4 }}>
                  <div style={{ fontSize: '0.9em' }}>
                    A folder already exists at that path. Point the project at it instead (no move)?
                  </div>
                  <button
                    type="button"
                    className="modal-btn"
                    style={{ marginTop: 8 }}
                    disabled={saving}
                    onClick={executeRepoint}
                  >
                    {saving ? 'Saving…' : 'Use existing folder'}
                  </button>
                </div>
              )}
            </>
          )}
              {!confirmMove && <ProjectAgentAccess project={project} />}
              {error && <div className="error">{error}</div>}
        </div>
        <div className="modal-footer">
          {confirmMove ? (
            repairWarning ? (
              <button type="button" className="modal-btn primary" onClick={onClose}>
                Close
              </button>
            ) : (
              <>
                <button
                  type="button"
                  className="modal-btn"
                  disabled={saving}
                  onClick={() => { setConfirmMove(null); setRepairWarning(null); }}
                >
                  Back
                </button>
                <button
                  type="button"
                  className="modal-btn primary"
                  disabled={saving}
                  onClick={executeMove}
                >
                  {saving ? 'Moving…' : 'Move folder'}
                </button>
              </>
            )
          ) : (
            <>
              <button type="button" className="modal-btn" onClick={onClose}>Cancel</button>
              <button
                type="submit"
                className="modal-btn primary"
                disabled={saving || !name.trim() || !pathTrimmed.startsWith('/')}
              >
                {saving ? 'Saving…' : 'Save'}
              </button>
            </>
          )}
        </div>
        {confirming === 'lan' && (
          <TrifectaConfirm
            phrase={PROJECT_WHOLE_LAN_CONFIRM}
            title="Allow broad local network access?"
            body="Agents in this project will be able to reach every HTTP service in that range (your whole network or a large part of it) on the listed ports, and a prompt-injected session could too."
            busy={saving}
            onConfirm={(phrase) => {
              setAcceptedLanConfirm(phrase);
              void save({ confirm: phrase });
            }}
            onCancel={() => {
              clearConfirms();
              setConfirming(null);
            }}
          />
        )}
        {confirming === 'plugins' && (
          <TrifectaConfirm
            phrase={PROJECT_PLUGINS_CONFIRM}
            title={project.remoteHostId ? 'Allow hub plugins and MCP with Internet off?' : 'Allow hub plugin calls with Internet off?'}
            body={project.remoteHostId
              ? 'Plugins and hub MCP servers still run on the hub with its normal network access. An agent in this project could use an enabled plugin or hub MCP server (such as web scraping) to fetch pages or send out anything it can read, even with Internet off.'
              : 'Plugins run on this computer with its normal network access. An agent in this project could use an enabled plugin (such as web scraping) to fetch pages or send out anything it can read, even with Internet off.'}
            busy={saving}
            onConfirm={(phrase) => {
              setAcceptedPluginsConfirm(phrase);
              void save({ confirmPlugins: phrase });
            }}
            onCancel={() => {
              clearConfirms();
              setConfirming(null);
            }}
          />
        )}
      </form>
    </div>
  );
}
