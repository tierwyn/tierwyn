import { useEffect, useMemo, useRef, useState } from 'react';
import type { GitWorkingTreeRef, GitWorktreeRemoveInspect } from '@tierwyn/shared';
import { ApiError, fetchGitWorktreeRemoveInspect, removeGitWorktree, UnauthorizedError } from '../api.js';
import {
  canRemoveWorktree, needsForce, shortenCwd, worktreeRemoveDisabledReason, worktreeRemoveWarnings,
} from '../gitWorkingTree.js';
import { ConfirmDialog } from './ConfirmDialog.js';
import { Modal } from './Modal.js';

export interface WorktreeListRow {
  cwd: string;
  label: string;
  branch: string;
  detached: boolean;
  source: GitWorkingTreeRef['source'];
}

/**
 * Removable checkouts only: linked worktrees and conversation-pinned trees of the same repo. The project
 * root (never removable) and nested repositories (their own repos, not worktrees) are dropped.
 */
export function worktreeRows(trees: GitWorkingTreeRef[], projectRootCwd: string): WorktreeListRow[] {
  const root = projectRootCwd.replace(/\/+$/, '') || projectRootCwd;
  return trees
    .filter((t) => t.source !== 'nested' && t.cwd.replace(/\/+$/, '') !== root)
    .map((t) => ({ cwd: t.cwd, label: t.label, branch: t.branch, detached: t.detached, source: t.source }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

/** `undefined` = inspect still loading; `{ error }` = the server could not answer (row shows "unavailable"). */
export type WorktreeInspectState = GitWorktreeRemoveInspect | { error: string } | undefined;

type Inspect = Exclude<WorktreeInspectState, undefined>;

const isInfo = (i: WorktreeInspectState): i is GitWorktreeRemoveInspect => !!i && !('error' in i);

export function worktreeStateLabel(i: WorktreeInspectState): { text: string; className: string } {
  if (!i) return { text: '…', className: 'git-wt-pill git-manage-muted' };
  if (!isInfo(i)) return { text: 'unavailable', className: 'git-wt-pill git-manage-muted' };
  if (i.isLocked) return { text: 'locked', className: 'git-wt-pill git-wt-pill--warning' };
  if (i.nested.length > 0) return { text: `${i.nested.length} nested`, className: 'git-wt-pill git-wt-pill--warning' };
  if (i.liveAgents.length > 0) return { text: `${i.liveAgents.length} agent(s)`, className: 'git-wt-pill git-wt-pill--branch' };
  if (i.isDirty) return { text: 'dirty', className: 'git-wt-pill git-wt-pill--warning' };
  if (i.detached) return { text: 'detached', className: 'git-wt-pill git-wt-pill--sync' };
  return { text: 'clean', className: 'git-wt-pill git-wt-pill--sync' };
}

/** Why this row's Remove is disabled: the server's reason, or a loading / unavailable placeholder. */
export function worktreeRowDisabledReason(i: WorktreeInspectState): string | null {
  if (!i) return 'Inspecting…';
  if (!isInfo(i)) return 'unavailable';
  return worktreeRemoveDisabledReason(i);
}

export interface WorktreeListTableProps {
  rows: WorktreeListRow[];
  /** Keyed by worktree cwd. */
  inspect: Record<string, WorktreeInspectState>;
  /** The worktree whose removal is in flight (its button shows the busy state). */
  busyCwd?: string | null;
  onRemove: (row: WorktreeListRow) => void;
}

/** Presentational table: one row per removable checkout with branch, shortened cwd, state and a guarded Remove button. */
export function WorktreeListTable({ rows, inspect, busyCwd = null, onRemove }: WorktreeListTableProps) {
  if (rows.length === 0) return <p className="git-wt-empty">No linked worktrees.</p>;
  return (
    <div className="git-manage-table" role="table" aria-label="Worktrees">
      <div className="git-manage-row git-manage-head" role="row">
        <span>Worktree</span><span>Branch</span><span>Path</span><span>State</span><span />
      </div>
      {rows.map((row) => {
        const i = inspect[row.cwd];
        const reason = worktreeRowDisabledReason(i);
        const state = worktreeStateLabel(i);
        const busy = busyCwd === row.cwd;
        return (
          <div className="git-manage-row" role="row" key={row.cwd} data-cwd={row.cwd}>
            <span className="git-manage-name" title={row.label}>{row.label}</span>
            <span className="git-manage-branch git-manage-mono">{row.detached ? 'HEAD' : row.branch}</span>
            <span className="git-manage-path git-manage-mono" title={row.cwd}>{shortenCwd(row.cwd)}</span>
            <span className="git-manage-state"><span className={state.className}>{state.text}</span></span>
            <span className="git-manage-action">
              <button
                type="button"
                className="modal-btn danger"
                disabled={reason !== null || busy}
                title={reason ?? `Remove ${row.cwd}`}
                onClick={() => onRemove(row)}
              >
                {busy ? 'Removing…' : 'Remove'}
              </button>
            </span>
          </div>
        );
      })}
    </div>
  );
}

interface Props {
  projectId?: string;
  conversationId?: string;
  trees: GitWorkingTreeRef[];
  /** cwd of the `source === 'project'` tree — never listed, never removable. */
  projectRootCwd: string;
  onClose: () => void;
  /** Refetch status (trees) after a removal. */
  onChanged: () => Promise<void> | void;
  /** The removed checkout — the parent drops it as the selected tree if it was selected. */
  onRemoved: (cwd: string) => void;
  onUnauthorized?: () => void;
}

interface PendingRemove {
  row: WorktreeListRow;
  force: boolean;
  /** Server message shown inside the dialog (stale inspect, refused at the last moment). */
  message: string | null;
}

/** "Manage worktrees…": every removable checkout with its remove preconditions; every guard is enforced server-side. */
export function GitWorktreeListModal({
  projectId, conversationId, trees, projectRootCwd, onClose, onChanged, onRemoved, onUnauthorized,
}: Props) {
  const rows = useMemo(() => worktreeRows(trees, projectRootCwd), [trees, projectRootCwd]);
  const cwdsKey = rows.map((r) => r.cwd).join('\n');
  const [inspect, setInspect] = useState<Record<string, WorktreeInspectState>>({});
  const [loadError, setLoadError] = useState<string | null>(null);
  const [pending, setPending] = useState<PendingRemove | null>(null);
  const [busy, setBusy] = useState(false);
  const onUnauthorizedRef = useRef(onUnauthorized);
  onUnauthorizedRef.current = onUnauthorized;

  // Inspect every row in parallel when the list changes (bounded by the list size).
  useEffect(() => {
    const cwds = cwdsKey ? cwdsKey.split('\n') : [];
    let cancelled = false;
    setInspect({});
    setLoadError(null);
    if (cwds.length === 0) return;
    Promise.all(cwds.map(async (cwd): Promise<Inspect> => {
      try {
        return await fetchGitWorktreeRemoveInspect({ conversationId, projectId, cwd });
      } catch (err) {
        if (err instanceof UnauthorizedError) throw err;
        return { error: err instanceof Error ? err.message : String(err) };
      }
    })).then((results) => {
      if (cancelled) return;
      const next: Record<string, WorktreeInspectState> = {};
      results.forEach((r, idx) => { next[cwds[idx]] = r; });
      setInspect(next);
    }).catch((err) => {
      if (cancelled) return;
      if (err instanceof UnauthorizedError) onUnauthorizedRef.current?.();
      else setLoadError(err instanceof Error ? err.message : String(err));
    });
    return () => { cancelled = true; };
  }, [conversationId, projectId, cwdsKey]);

  const pendingInfo: Inspect | undefined = pending ? inspect[pending.row.cwd] : undefined;

  const confirmRemove = async () => {
    if (!pending || busy) return;
    const info = pendingInfo && isInfo(pendingInfo) ? pendingInfo : null;
    if (!info || !canRemoveWorktree(info)) return;
    if (needsForce(info) && !pending.force) return;
    const { row, force } = pending;
    setBusy(true);
    try {
      await removeGitWorktree({ conversationId, projectId, cwd: row.cwd, ...(force ? { force: true } : {}) });
      setPending(null);
      onRemoved(row.cwd);
      await onChanged();
    } catch (err) {
      if (err instanceof UnauthorizedError) { onUnauthorizedRef.current?.(); return; }
      if (err instanceof ApiError && err.code === 'dirty' && !force) {
        // Stale inspect: files appeared since we looked — the force checkbox is now required.
        setInspect((prev) => ({ ...prev, [row.cwd]: { ...info, isDirty: true } }));
        setPending({ row, force: false, message: err.message });
        return;
      }
      setPending({ row, force, message: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const warnings = pendingInfo && isInfo(pendingInfo) ? worktreeRemoveWarnings(pendingInfo) : [];
  const forceRequired = !!pendingInfo && isInfo(pendingInfo) && needsForce(pendingInfo);

  return (
    <>
      <Modal title="Manage worktrees" onClose={onClose} className="git-manage-modal">
        <div className="git-manage-sub">
          <span>Project root</span>
          <span className="git-manage-mono" title={projectRootCwd}>{projectRootCwd}</span>
        </div>
        {loadError && <div className="git-wt-feedback git-wt-feedback--error">{loadError}</div>}
        <WorktreeListTable
          rows={rows}
          inspect={inspect}
          busyCwd={busy && pending ? pending.row.cwd : null}
          onRemove={(row) => setPending({ row, force: false, message: null })}
        />
      </Modal>

      {pending && (
        <ConfirmDialog
          danger
          title="Remove worktree"
          confirmLabel="Remove worktree"
          busy={busy}
          confirmDisabled={forceRequired && !pending.force}
          onCancel={() => setPending(null)}
          onConfirm={() => void confirmRemove()}
          overlayClassName="modal-overlay--stack-2"
          body={
          <div>
            <div>
              Remove <strong>{pending.row.label}</strong> (<span className="git-manage-mono" title={pending.row.cwd}>{pending.row.cwd}</span>
              {pending.row.detached ? ', detached HEAD' : `, branch ${pending.row.branch}`})?
            </div>
            {warnings.length > 0 && (
              <ul className="git-manage-warnings">
                {warnings.map((w) => <li key={w}>{w}</li>)}
              </ul>
            )}
            {forceRequired && (
              <label className="git-manage-force">
                <input
                  type="checkbox"
                  checked={pending.force}
                  onChange={(e) => setPending({ ...pending, force: e.target.checked })}
                />
                Remove anyway (force)
              </label>
            )}
            {pending.message && <div className="git-wt-feedback git-wt-feedback--error">{pending.message}</div>}
          </div>
          }
        />
      )}
    </>
  );
}
