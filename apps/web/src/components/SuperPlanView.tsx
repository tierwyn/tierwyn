import { useState } from 'react';
import { PAUSE_REASON_TEXT, type Project, type SuperCardDto, type WorkRequestDto } from '@tierwyn/shared';
import { patchWorkRequest, resumeSuperCard, stopSuperCard } from '../api.js';
import { currentStep } from '../superCards.js';
import { ConfirmDialog } from './ConfirmDialog.js';
import { SuperNotesField } from './SuperNotesField.js';

const STATUS_LABEL: Partial<Record<WorkRequestDto['status'], string>> = {
  waiting: 'Waiting',
  open: 'Running',
  stuck: 'Running',
  settled: 'Done',
  cancelled: 'Cancelled',
};

interface Props {
  card: SuperCardDto;
  projects: Project[];
  onSelectConversation?: (conversationId: string) => void;
  onChanged?: () => void;
}

/** Progress and controls for an approved plan. */
export function SuperPlanView({ card, projects, onSelectConversation, onChanged }: Props) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmStop, setConfirmStop] = useState(false);
  // Held locally while editing, so a card refresh cannot overwrite it.
  const [edit, setEdit] = useState<{ id: string; goal: string; doneWhen: string; notes: string; pauseAfter: boolean;
    /** The revision this edit started from, so a change made elsewhere is not overwritten silently. */
    revision?: number } | null>(null);

  const cur = currentStep(card);
  const paused = card.planState === 'paused';
  const active = paused || card.planState === 'running';
  const notDone = cur?.status === 'settled' && cur.outcome !== 'done';

  async function run(action: () => Promise<unknown>) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (e) {
      const err = e as { decision?: string; message?: string };
      setError(err.decision === 'card_changed'
        ? 'This plan changed. Check it and try again.'
        : err.decision ?? err.message ?? 'Request failed');
    } finally {
      setBusy(false);
      onChanged?.();
    }
  }

  const save = () => run(async () => {
    const { id, revision = card.revision, ...patch } = edit!;
    try {
      await patchWorkRequest(id, { ...patch, revision }, card.superId);
    } catch (e) {
      // Warned once; saving again is a deliberate overwrite.
      if ((e as { decision?: string }).decision === 'card_changed') {
        setEdit((prev) => prev && { ...prev, revision: undefined });
      }
      throw e;
    }
    setEdit(null);
  });

  const chatLink = (id: string) => onSelectConversation && (
    <button type="button" className="super-card-conv-link" onClick={() => onSelectConversation(id)}>
      Open chat
    </button>
  );

  return (
    <div className="super-card">
      <div className="super-card-header">
        <div className="super-card-header-left">
          <span className="super-card-title">Plan · {card.requests.length} steps, in order</span>
          <span className="super-card-badge">{card.planState}</span>
        </div>
      </div>

      {paused && card.pauseReason && (
        <div className="super-card-banner super-card-banner--decision">{PAUSE_REASON_TEXT[card.pauseReason]}</div>
      )}

      <div className="super-card-requests">
        {card.requests.map((r, i) => {
          const needsYou = paused && r.id === cur?.id && r.outcome !== 'done';
          const editing = edit?.id === r.id && r.status === 'waiting';
          return (
            <div key={r.id} className="super-card-request">
              <div className="super-card-request-head">
                <span className="super-card-project">
                  {i + 1}. {projects.find((p) => p.id === r.projectId)?.name ?? r.projectId}
                </span>
                <span className="super-card-badge">{needsYou ? 'Needs you' : STATUS_LABEL[r.status] ?? r.status}</span>
              </div>
              {editing ? (
                <>
                  <label className="modal-field">
                    <span className="modal-label">Goal</span>
                    <textarea rows={2} className="modal-input super-card-textarea" value={edit.goal}
                      onChange={(e) => setEdit({ ...edit, goal: e.target.value })} />
                  </label>
                  <label className="modal-field">
                    <span className="modal-label">Done when</span>
                    <textarea rows={2} className="modal-input super-card-textarea" value={edit.doneWhen}
                      onChange={(e) => setEdit({ ...edit, doneWhen: e.target.value })} />
                  </label>
                  <SuperNotesField label="Notes" value={edit.notes} onChange={(notes) => setEdit({ ...edit, notes })} />
                  <label className="super-card-toggle-row">
                    <span className="modal-label">Check with me before the next step</span>
                    <input type="checkbox" checked={edit.pauseAfter}
                      onChange={(e) => setEdit({ ...edit, pauseAfter: e.target.checked })} />
                  </label>
                  <div className="super-card-actions">
                    <button type="button" className="modal-btn" disabled={busy} onClick={() => setEdit(null)}>Cancel</button>
                    <button type="button" className="modal-btn primary" disabled={busy} onClick={save}>Save</button>
                  </div>
                </>
              ) : (
                <>
                  <p className="super-card-notes">{r.goal}</p>
                  {r.doneWhen && <p className="super-card-notes">Done when: {r.doneWhen}</p>}
                  {r.notes && (
                    <details>
                      <summary>Includes {r.notes.length} characters of notes</summary>
                      <p className="super-card-notes">{r.notes}</p>
                    </details>
                  )}
                  {r.reportedOutcome && r.id === cur?.id && paused && (
                    <p className="super-card-notes">Agent reported {r.reportedOutcome}.</p>
                  )}
                  {(r.reportedSummary ?? r.resultSummary) && (
                    <details>
                      <summary>Report</summary>
                      <p className="super-card-notes">{r.reportedSummary ?? r.resultSummary}</p>
                    </details>
                  )}
                  {r.targetConversationId && r.status !== 'waiting' && chatLink(r.targetConversationId)}
                  {active && r.status === 'waiting' && (
                    <button type="button" className="super-card-conv-link"
                      onClick={() => setEdit({
                        id: r.id, goal: r.goal, doneWhen: r.doneWhen, notes: r.notes, pauseAfter: r.pauseAfter,
                        revision: card.revision,
                      })}>
                      Edit
                    </button>
                  )}
                </>
              )}
            </div>
          );
        })}
      </div>

      {card.sharedNotes && (
        <details>
          <summary>Shared notes ({card.sharedNotes.length} characters)</summary>
          <p className="super-card-notes">{card.sharedNotes}</p>
        </details>
      )}

      {error && <div className="super-card-banner super-card-banner--error spawn-approval-error">{error}</div>}

      {active && (
        <div className="super-card-actions">
          <button type="button" className="modal-btn danger" disabled={busy} onClick={() => setConfirmStop(true)}>
            Stop plan
          </button>
          {paused && notDone && (
            <button type="button" className="modal-btn" disabled={busy}
              onClick={() => run(() => resumeSuperCard(card.id, 'retry', card.revision, card.superId))}>
              Try again
            </button>
          )}
          {paused && (
            <button type="button" className="modal-btn primary" disabled={busy}
              onClick={() => run(() => resumeSuperCard(card.id, 'continue', card.revision, card.superId))}>
              {notDone ? 'Accept and continue' : 'Continue'}
            </button>
          )}
        </div>
      )}

      {confirmStop && (
        <ConfirmDialog
          title="Stop plan"
          confirmLabel="Stop plan"
          danger
          body={(
            <>
              Steps that have not started are cancelled. A step that is already running is not stopped.
              {(cur?.status === 'open' || cur?.status === 'stuck') && cur.targetConversationId && (
                <> {chatLink(cur.targetConversationId)} to stop it there.</>
              )}
            </>
          )}
          onCancel={() => setConfirmStop(false)}
          onConfirm={() => {
            setConfirmStop(false);
            void run(() => stopSuperCard(card.id, card.revision, card.superId));
          }}
        />
      )}
    </div>
  );
}
