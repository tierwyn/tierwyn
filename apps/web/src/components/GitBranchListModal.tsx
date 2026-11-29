import { useEffect, useMemo, useRef, useState } from 'react';
import type { GitBranchDeleteInspect, GitBranchRef } from '@tierwyn/shared';
import { ApiError, deleteWorkingTreeBranch, fetchGitBranchDeleteInspect, UnauthorizedError } from '../api.js';
import {
  branchDeleteDisabledReason, branchDeleteWarnings, canDeleteBranch, needsForce,
} from '../gitWorkingTree.js';
import { ConfirmDialog } from './ConfirmDialog.js';
import { Modal } from './Modal.js';

export interface BranchListRow {
  name: string;
  isRemote: false;
  isCurrent: boolean;
  shortSha: string;
  upstream?: string;
}

/** Local branches only, current first, then by name — the rows the manage table shows. */
export function branchRows(branches: GitBranchRef[]): BranchListRow[] {
  return branches
    .filter((b) => !b.isRemote)
    .map((b) => ({
      name: b.name,
      isRemote: false as const,
      isCurrent: b.isCurrent,
      shortSha: b.shortSha,
      ...(b.upstream ? { upstream: b.upstream } : {}),
    }))
    .sort((a, b) => Number(b.isCurrent) - Number(a.isCurrent) || a.name.localeCompare(b.name));
}

/** `undefined` = inspect still loading; `{ error }` = the server could not answer (row shows "unavailable"). */
export type BranchInspectState = GitBranchDeleteInspect | { error: string } | undefined;

type Inspect = Exclude<BranchInspectState, undefined>;

const isInfo = (i: BranchInspectState): i is GitBranchDeleteInspect => !!i && !('error' in i);

export function branchStateLabel(i: BranchInspectState): { text: string; className: string } {
  if (!i) return { text: '…', className: 'git-wt-pill git-manage-muted' };
  if (!isInfo(i)) return { text: 'unavailable', className: 'git-wt-pill git-manage-muted' };
  if (i.isCurrent) return { text: 'current', className: 'git-wt-pill git-wt-pill--branch' };
  if (i.isMerged) return { text: `merged into ${i.mergedInto ?? 'HEAD'}`, className: 'git-wt-pill git-wt-pill--sync' };
  return { text: 'unmerged', className: 'git-wt-pill git-wt-pill--warning' };
}

/** Why this row's Delete is disabled: the server's reason, or a loading / unavailable placeholder. */
export function branchRowDisabledReason(i: BranchInspectState): string | null {
  if (!i) return 'Inspecting…';
  if (!isInfo(i)) return 'unavailable';
  return branchDeleteDisabledReason(i);
}

export interface BranchListTableProps {
  rows: BranchListRow[];
  /** Keyed by branch name. */
  inspect: Record<string, BranchInspectState>;
  /** The branch whose delete is in flight (its button shows the busy state). */
  busyName?: string | null;
  onDelete: (row: BranchListRow) => void;
}

/** Presentational table: one row per local branch with sha, upstream, state badge and a guarded Delete button. */
export function BranchListTable({ rows, inspect, busyName = null, onDelete }: BranchListTableProps) {
  if (rows.length === 0) return <p className="git-wt-empty">No local branches.</p>;
  return (
    <div className="git-manage-table" role="table" aria-label="Local branches">
      <div className="git-manage-row git-manage-head" role="row">
        <span>Branch</span><span>Sha</span><span>Upstream</span><span>State</span><span />
      </div>
      {rows.map((row) => {
        const i = inspect[row.name];
        const reason = branchRowDisabledReason(i);
        const state = branchStateLabel(i);
        const busy = busyName === row.name;
        return (
          <div className="git-manage-row" role="row" key={row.name} data-branch={row.name}>
            <span className="git-manage-name git-manage-mono" title={row.name}>{row.name}</span>
            <span className="git-manage-sha git-manage-mono">{row.shortSha || '—'}</span>
            <span className="git-manage-upstream git-manage-mono" title={row.upstream}>{row.upstream ?? '—'}</span>
            <span className="git-manage-state"><span className={state.className}>{state.text}</span></span>
            <span className="git-manage-action">
              <button
                type="button"
                className="modal-btn danger"
                disabled={reason !== null || busy}
                title={reason ?? `Delete ${row.name}`}
                onClick={() => onDelete(row)}
              >
                {busy ? 'Deleting…' : 'Delete'}
              </button>
            </span>
          </div>
        );
      })}
    </div>
  );
}

interface Props {
  cwd: string;
  conversationId?: string;
  projectId?: string;
  branches: GitBranchRef[];
  onClose: () => void;
  /** Refetch branches + status after a delete. */
  onChanged: () => Promise<void> | void;
  /** Fires after a successful delete, before `onChanged` (the parent shows the success notice). */
  onDeleted?: (branch: string) => void;
  onUnauthorized?: () => void;
}

interface PendingDelete {
  row: BranchListRow;
  force: boolean;
  /** Server message shown inside the dialog (stale inspect, refused at the last moment). */
  message: string | null;
}

/** "Manage branches…": every local branch with its delete preconditions; every guard is enforced server-side. */
export function GitBranchListModal({
  cwd, conversationId, projectId, branches, onClose, onChanged, onDeleted, onUnauthorized,
}: Props) {
  const rows = useMemo(() => branchRows(branches), [branches]);
  const namesKey = rows.map((r) => r.name).join('\n');
  const [inspect, setInspect] = useState<Record<string, BranchInspectState>>({});
  const [loadError, setLoadError] = useState<string | null>(null);
  const [pending, setPending] = useState<PendingDelete | null>(null);
  const [busy, setBusy] = useState(false);
  const onUnauthorizedRef = useRef(onUnauthorized);
  onUnauthorizedRef.current = onUnauthorized;

  // Inspect every row in parallel when the list changes (bounded by the list size).
  useEffect(() => {
    const names = namesKey ? namesKey.split('\n') : [];
    let cancelled = false;
    setInspect({});
    setLoadError(null);
    if (names.length === 0) return;
    Promise.all(names.map(async (name): Promise<Inspect> => {
      try {
        return await fetchGitBranchDeleteInspect({ cwd, conversationId, projectId, branch: name });
      } catch (err) {
        if (err instanceof UnauthorizedError) throw err;
        return { error: err instanceof Error ? err.message : String(err) };
      }
    })).then((results) => {
      if (cancelled) return;
      const next: Record<string, BranchInspectState> = {};
      results.forEach((r, idx) => { next[names[idx]] = r; });
      setInspect(next);
    }).catch((err) => {
      if (cancelled) return;
      if (err instanceof UnauthorizedError) onUnauthorizedRef.current?.();
      else setLoadError(err instanceof Error ? err.message : String(err));
    });
    return () => { cancelled = true; };
  }, [cwd, conversationId, projectId, namesKey]);

  const pendingInfo: Inspect | undefined = pending ? inspect[pending.row.name] : undefined;

  const confirmDelete = async () => {
    if (!pending || busy) return;
    const info = pendingInfo && isInfo(pendingInfo) ? pendingInfo : null;
    if (!info || !canDeleteBranch(info)) return;
    if (needsForce(info) && !pending.force) return;
    const { row, force } = pending;
    setBusy(true);
    try {
      await deleteWorkingTreeBranch({ cwd, conversationId, projectId, branch: row.name, ...(force ? { force: true } : {}) });
      setPending(null);
      setInspect((prev) => {
        const next = { ...prev };
        delete next[row.name];
        return next;
      });
      onDeleted?.(row.name);
      await onChanged();
    } catch (err) {
      if (err instanceof UnauthorizedError) { onUnauthorizedRef.current?.(); return; }
      if (err instanceof ApiError && err.code === 'unmerged' && !force) {
        // Stale inspect: the branch gained commits since we looked — the force checkbox is now required.
        setInspect((prev) => ({ ...prev, [row.name]: { ...info, isMerged: false, mergedInto: null } }));
        setPending({ row, force: false, message: err.message });
        return;
      }
      setPending({ row, force, message: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const warnings = pendingInfo && isInfo(pendingInfo) ? branchDeleteWarnings(pendingInfo) : [];
  const forceRequired = !!pendingInfo && isInfo(pendingInfo) && needsForce(pendingInfo);

  return (
    <>
      <Modal title="Manage branches" onClose={onClose} className="git-manage-modal">
        <div className="git-manage-sub">
          <span>Repository</span>
          <span className="git-manage-mono" title={cwd}>{cwd}</span>
        </div>
        {loadError && <div className="git-wt-feedback git-wt-feedback--error">{loadError}</div>}
        <BranchListTable
          rows={rows}
          inspect={inspect}
          busyName={busy && pending ? pending.row.name : null}
          onDelete={(row) => setPending({ row, force: false, message: null })}
        />
      </Modal>

      {pending && (
        <ConfirmDialog
          danger
          title="Delete branch"
          confirmLabel="Delete branch"
          busy={busy}
          confirmDisabled={forceRequired && !pending.force}
          onCancel={() => setPending(null)}
          onConfirm={() => void confirmDelete()}
          overlayClassName="modal-overlay--stack-2"
          body={
          <div>
            <div>
              Delete <strong className="git-manage-mono">{pending.row.name}</strong> in <span className="git-manage-mono" title={cwd}>{cwd}</span>?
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
                Delete anyway (force)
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
