import { useState, useEffect } from 'react';
import type {
  SuperCardDto,
  Project,
  Conversation,
  AgentProfile,
  SpawnTemplate,
} from '@tierwyn/shared';
import {
  initDraft,
  editRequest,
  refreshDraft,
  requestPatch,
  requestUsesTemplate,
  draftErrors,
  cardBadge,
  expiresInLabel,
  moveStep,
  removeStep,
  type CardDraftState,
} from '../superCards.js';
import {
  api,
  patchSuperCard,
  patchWorkRequest,
  approveSuperCard,
  rejectSuperCard,
  listProjectConversations,
} from '../api.js';
import { SelectDropdown, type SelectDropdownOption } from './SelectDropdown.js';
import { ModelSelector } from './ModelSelector.js';
import { SuperNotesField } from './SuperNotesField.js';

const DESIGNATIONS = [
  '',
  'orchestrator',
  'planner',
  'implementer',
  'reviewer',
  'research',
  'translator',
  'troubleshooter',
  'general-purpose',
  'code-architect',
  'documentation-lead',
  'testing-specialist',
] as const;

const DESIGNATION_OPTIONS: SelectDropdownOption<string>[] = DESIGNATIONS.map((d) => ({
  value: d,
  label: d || 'None',
}));

export interface SuperCardViewProps {
  card: SuperCardDto;
  projects: Project[];
  profiles: AgentProfile[];
  onSelectConversation?: (conversationId: string) => void;
  onSettled?: () => void;
}

export function SuperCardView({
  card,
  projects,
  profiles,
  onSelectConversation,
  onSettled,
}: SuperCardViewProps) {
  const [draft, setDraft] = useState<CardDraftState>(() => initDraft(card));
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [decisionMsg, setDecisionMsg] = useState<string | null>(null);
  const [convsByProject, setConvsByProject] = useState<Record<string, Conversation[]>>({});
  const [templates, setTemplates] = useState<SpawnTemplate[]>([]);

  useEffect(() => {
    setDraft((prev) => refreshDraft(prev, card));
  }, [card]);

  useEffect(() => {
    let cancelled = false;
    api.listTemplates()
      .then((list) => {
        if (!cancelled) setTemplates(list);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const projectIds = Array.from(new Set(card.requests.map((r) => r.projectId)));
    let cancelled = false;
    for (const pid of projectIds) {
      listProjectConversations(pid, { limit: 20 })
        .then((res) => {
          if (cancelled) return;
          setConvsByProject((prev) => ({
            ...prev,
            [pid]: res.conversations.filter((c) => !c.parentConversationId),
          }));
        })
        .catch(() => {});
    }
    return () => {
      cancelled = true;
    };
  }, [card]);

  const badge = cardBadge(card);
  const expiry = expiresInLabel(card.expiresAt, Date.now());
  const errors = draftErrors(draft, card.ordered);
  const isPlan = card.ordered && draft.requests.length > 1;
  const hasErrors = Object.keys(errors).length > 0;
  const enabledProfiles = profiles.filter((p) => p.enabled !== false);

  async function handleApprove() {
    if (busy || hasErrors) return;
    setBusy(true);
    setErrorMsg(null);
    setDecisionMsg(null);
    // Each edit bumps the revision; approve exactly what results from them. Unsaved edits are sent
    // against the revision they started from, so a change made elsewhere is not overwritten silently.
    let revision = draft.baseRevision ?? card.revision;
    try {
      if (draft.orderDirty || draft.sharedDirty) {
        const res = await patchSuperCard(card.id, {
          revision,
          ...(draft.sharedDirty ? { sharedNotes: draft.sharedNotes ?? '' } : {}),
          ...(draft.orderDirty ? { requestIds: draft.requests.map((r) => r.id) } : {}),
        }, card.superId);
        revision = res.card.revision;
      }
      for (const req of draft.requests) {
        if (req.dirty) {
          const res = await patchWorkRequest(req.id, { ...requestPatch(req), revision }, card.superId);
          revision = res.revision;
        }
      }
      await approveSuperCard(card.id, revision, card.superId);
      onSettled?.();
    } catch (err: unknown) {
      const e = err as { status?: number; decision?: string; message?: string };
      // Keep our own saves' revision; after a conflict, rebase once the operator has been warned.
      setDraft((d) => ({ ...d, baseRevision: e.decision === 'card_changed' ? undefined : revision }));
      if (e.decision === 'card_changed') {
        setDecisionMsg('This card changed elsewhere. Check it; approving again keeps your edits.');
      } else if (e.status === 409 && e.decision) {
        setDecisionMsg(e.decision);
      } else {
        setErrorMsg(e.message ?? 'Failed to approve card');
      }
      onSettled?.(); // reload; the operator's edits stay in the draft
    } finally {
      setBusy(false);
    }
  }

  async function handleReject() {
    if (busy) return;
    setBusy(true);
    setErrorMsg(null);
    setDecisionMsg(null);
    try {
      await rejectSuperCard(card.id, card.superId);
      onSettled?.();
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to reject card');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="super-card">
      <div className="super-card-header">
        <div className="super-card-header-left">
          <span className="super-card-title">
            {isPlan ? `Plan · ${draft.requests.length} steps, in order` : 'Approval Card'}
          </span>
          {badge && (
            <span className="super-card-badge">
              {badge}
            </span>
          )}
          <span className="super-card-expiry">{expiry}</span>
        </div>
        {onSelectConversation ? (
          <button
            type="button"
            className="super-card-conv-link"
            onClick={() => onSelectConversation(card.conversationId)}
            title={card.conversationId}
          >
            conv:{card.conversationId.slice(0, 8)}
          </button>
        ) : (
          <span className="super-card-conv-id">{card.conversationId.slice(0, 8)}</span>
        )}
      </div>

      {card.holdReason && (
        <div className="super-card-banner super-card-banner--decision">
          Waiting for you. {card.holdReason}.
        </div>
      )}

      <SuperNotesField
        label={`Shared notes — sent to every project in this ${isPlan ? 'plan' : 'card'}`}
        value={draft.sharedNotes ?? ''}
        onChange={(v) => setDraft((s) => ({ ...s, sharedNotes: v, sharedDirty: true }))}
      />
      {errors.shared?.map((err) => <span key={err} className="modal-field-error">{err}</span>)}

      <div className="super-card-requests">
        {draft.requests.map((req, index) => {
          const project = projects.find((p) => p.id === req.projectId);
          const projectConvs = convsByProject[req.projectId] ?? [];
          const usesTemplate = requestUsesTemplate(req);
          const activeTemplate = usesTemplate
            ? templates.find((t) => t.name === req.templateName)
            : undefined;
          const activeRoster = activeTemplate ? activeTemplate.roles.map((r) => r.profileId) : [];
          const availableProfiles = activeRoster.length > 0
            ? enabledProfiles.filter((p) => activeRoster.includes(p.id))
            : enabledProfiles;
          const reqErrors = errors[req.id] ?? [];

          const convOptions: SelectDropdownOption<string>[] = [
            { value: '', label: 'Select conversation…' },
            ...projectConvs.map((c) => ({
              value: c.id,
              label: c.title || c.id.slice(0, 8),
            })),
          ];
          if (
            req.targetConversationId &&
            !projectConvs.some((c) => c.id === req.targetConversationId)
          ) {
            convOptions.push({
              value: req.targetConversationId,
              label: req.targetConversationId.slice(0, 8),
            });
          }

          const templateOptions: SelectDropdownOption<string>[] = [
            { value: '', label: 'None' },
            ...templates.map((t) => ({ value: t.name, label: t.name })),
          ];
          if (
            req.templateName &&
            !templates.some((t) => t.name === req.templateName)
          ) {
            templateOptions.push({ value: req.templateName, label: req.templateName });
          }

          const cardProfiles: AgentProfile[] =
            req.profileId && !availableProfiles.some((p) => p.id === req.profileId)
              ? [
                  ...availableProfiles,
                  profiles.find((p) => p.id === req.profileId) ?? {
                    id: req.profileId,
                    label: req.profileId,
                    description: '',
                    agentType: req.profileId.includes(':')
                      ? req.profileId.split(':')[0]!
                      : 'other',
                    model: req.profileId,
                    enabled: true,
                    vision: false,
                    steer: false,
                  },
                ]
              : availableProfiles;

          return (
            <div key={req.id} className="super-card-request">
              <div className="super-card-request-head">
                <span className="super-card-project">
                  {isPlan ? `${index + 1}. ` : ''}{project ? project.name : req.projectId}
                </span>
                {card.ordered && (
                  <div className="super-card-step-moves">
                    <button type="button" className="super-card-seg-btn" aria-label="Move step up"
                      disabled={busy || index === 0}
                      onClick={() => setDraft((s) => moveStep(s, req.id, -1))}>↑</button>
                    <button type="button" className="super-card-seg-btn" aria-label="Move step down"
                      disabled={busy || index === draft.requests.length - 1}
                      onClick={() => setDraft((s) => moveStep(s, req.id, 1))}>↓</button>
                    <button type="button" className="super-card-seg-btn" aria-label="Remove step"
                      disabled={busy || draft.requests.length < 2}
                      onClick={() => setDraft((s) => removeStep(s, req.id))}>✕</button>
                  </div>
                )}
                <div className="super-card-seg" role="group" aria-label="Target mode">
                  <button
                    type="button"
                    aria-pressed={req.mode === 'new'}
                    className={`super-card-seg-btn${req.mode === 'new' ? ' is-active' : ''}`}
                    onClick={() => setDraft((s) => editRequest(s, req.id, { mode: 'new' }))}
                  >
                    New
                  </button>
                  <button
                    type="button"
                    aria-pressed={req.mode === 'existing'}
                    className={`super-card-seg-btn${req.mode === 'existing' ? ' is-active' : ''}`}
                    onClick={() => setDraft((s) => editRequest(s, req.id, { mode: 'existing' }))}
                  >
                    Existing
                  </button>
                </div>
              </div>

              {req.mode === 'existing' && (
                <div className="modal-field">
                  <span className="modal-label">Target conversation</span>
                  <SelectDropdown<string>
                    options={convOptions}
                    value={req.targetConversationId ?? ''}
                    onChange={(v) =>
                      setDraft((s) =>
                        editRequest(s, req.id, { targetConversationId: v || undefined }),
                      )
                    }
                    placement="bottom"
                    searchable={projectConvs.length > 8}
                  />
                </div>
              )}

              <div className="modal-field">
                <label className="modal-label" htmlFor={`super-card-goal-${req.id}`}>
                  Goal
                </label>
                <textarea
                  id={`super-card-goal-${req.id}`}
                  rows={2}
                  className="modal-input super-card-textarea"
                  value={req.goal}
                  onChange={(e) => setDraft((s) => editRequest(s, req.id, { goal: e.target.value }))}
                />
              </div>

              {card.ordered && (
                <div className="modal-field">
                  <label className="modal-label" htmlFor={`super-card-done-${req.id}`}>
                    Done when
                  </label>
                  <textarea
                    id={`super-card-done-${req.id}`}
                    rows={2}
                    className="modal-input super-card-textarea"
                    value={req.doneWhen ?? ''}
                    onChange={(e) => setDraft((s) => editRequest(s, req.id, { doneWhen: e.target.value }))}
                  />
                </div>
              )}

              <SuperNotesField
                label="Notes"
                value={req.notes ?? ''}
                onChange={(v) => setDraft((s) => editRequest(s, req.id, { notes: v }))}
              />

              {card.ordered && index < draft.requests.length - 1 && (
                <div className="super-card-toggle-row">
                  <span className="modal-label">Check with me before the next step</span>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={req.pauseAfter === true}
                    aria-label="Check with me before the next step"
                    className={`toggle-switch${req.pauseAfter ? ' on' : ''}`}
                    onClick={() => setDraft((s) => editRequest(s, req.id, { pauseAfter: !req.pauseAfter }))}
                  >
                    <span className="toggle-knob" />
                  </button>
                </div>
              )}

              {req.intentQuote && (
                <blockquote className="super-card-quote">
                  “{req.intentQuote}”
                </blockquote>
              )}

              {req.pointers.length > 0 && (
                <ul className="super-card-pointers">
                  {req.pointers.map((p, idx) => (
                    <li key={idx}>
                      {p.kind === 'file'
                        ? `file: ${p.path}`
                        : p.kind === 'conversation'
                          ? `conv: ${p.id.slice(0, 8)}`
                          : `memory: #${p.id}`}
                    </li>
                  ))}
                </ul>
              )}

              <div className="super-card-grid">
                {usesTemplate && (
                  <div className="modal-field">
                    <span className="modal-label">Template</span>
                    <SelectDropdown<string>
                      options={templateOptions}
                      value={req.templateName ?? ''}
                      onChange={(v) =>
                        setDraft((s) =>
                          editRequest(s, req.id, {
                            templateName: v || undefined,
                          }),
                        )
                      }
                      placement="bottom"
                    />
                  </div>
                )}

                <div className="modal-field">
                  <span className="modal-label">Model</span>
                  <ModelSelector
                    profiles={cardProfiles}
                    selectedProfileId={req.profileId}
                    onChange={(v) =>
                      setDraft((s) => editRequest(s, req.id, { profileId: v }))
                    }
                    placement="bottom"
                    allowEmpty
                  />
                </div>

                <div className="modal-field">
                  <span className="modal-label">Designation</span>
                  <SelectDropdown<string>
                    options={DESIGNATION_OPTIONS}
                    value={req.designation ?? ''}
                    onChange={(v) =>
                      setDraft((s) =>
                        editRequest(s, req.id, { designation: v || undefined }),
                      )
                    }
                    placement="bottom"
                  />
                </div>
              </div>

              {usesTemplate && (
                <div className="super-card-toggle-row">
                  <span className="modal-label">
                    Allow delegation
                    {req.templateName && !req.delegation && (
                      <span className="super-card-toggle-hint"> (off — template won&apos;t attach)</span>
                    )}
                  </span>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={req.delegation}
                    aria-label="Allow delegation"
                    disabled={!req.templateName}
                    className={`toggle-switch${req.delegation ? ' on' : ''}`}
                    onClick={() =>
                      setDraft((s) => editRequest(s, req.id, { delegation: !req.delegation }))
                    }
                  >
                    <span className="toggle-knob" />
                  </button>
                </div>
              )}

              {req.rationale && (
                <details className="super-card-rationale">
                  <summary className="super-card-rationale-summary">Rationale</summary>
                  <p className="super-card-rationale-body">{req.rationale}</p>
                </details>
              )}

              {reqErrors.length > 0 && (
                <ul className="super-card-req-errors">
                  {reqErrors.map((err, i) => (
                    <li key={i} className="modal-field-error">
                      {err}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          );
        })}
      </div>

      {decisionMsg && (
        <div className="super-card-banner super-card-banner--decision">
          {decisionMsg}
        </div>
      )}
      {errorMsg && (
        <div className="super-card-banner super-card-banner--error spawn-approval-error">
          {errorMsg}
        </div>
      )}

      <div className="super-card-actions">
        <button
          type="button"
          disabled={busy}
          onClick={handleReject}
          className="modal-btn danger"
        >
          Reject
        </button>
        <button
          type="button"
          disabled={busy || hasErrors}
          onClick={handleApprove}
          className="modal-btn primary"
        >
          {busy ? 'Working…' : isPlan ? 'Approve plan' : 'Approve'}
        </button>
      </div>
    </div>
  );
}
