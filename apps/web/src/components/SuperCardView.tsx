import { useState, useEffect } from 'react';
import type {
  SuperCardDto,
  Project,
  Conversation,
  AgentProfile,
} from '@tierwyn/shared';
import {
  initDraft,
  editRequest,
  draftErrors,
  cardBadge,
  expiresInLabel,
  type CardDraftState,
} from '../superCards.js';
import {
  patchWorkRequest,
  approveSuperCard,
  rejectSuperCard,
  listProjectConversations,
  listProjectTemplates,
  type ProjectTemplateDto,
} from '../api.js';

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
  const [templatesByProject, setTemplatesByProject] = useState<Record<string, ProjectTemplateDto[]>>({});

  useEffect(() => {
    setDraft(initDraft(card));
  }, [card]);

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
      listProjectTemplates(pid)
        .then((res) => {
          if (cancelled) return;
          setTemplatesByProject((prev) => ({
            ...prev,
            [pid]: res.templates,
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
  const errors = draftErrors(draft);
  const hasErrors = Object.keys(errors).length > 0;
  const enabledProfiles = profiles.filter((p) => p.enabled !== false);

  async function handleApprove() {
    if (busy || hasErrors) return;
    setBusy(true);
    setErrorMsg(null);
    setDecisionMsg(null);
    try {
      for (const req of draft.requests) {
        if (req.dirty) {
          await patchWorkRequest(req.id, {
            mode: req.mode,
            targetConversationId: req.targetConversationId,
            goal: req.goal,
            templateName: req.templateName,
            profileId: req.profileId,
            designation: req.designation,
            delegation: req.delegation,
          });
        }
      }
      await approveSuperCard(card.id);
      onSettled?.();
    } catch (err: unknown) {
      const e = err as { status?: number; decision?: string; message?: string };
      if (e.status === 409 && e.decision) {
        setDecisionMsg(e.decision);
      } else {
        setErrorMsg(e.message ?? 'Failed to approve card');
      }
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
      await rejectSuperCard(card.id);
      onSettled?.();
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to reject card');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="rounded-lg border border-zinc-700/70 bg-zinc-900/80 p-3 text-xs text-zinc-200 space-y-3">
      <div className="flex items-center justify-between gap-2 border-b border-zinc-800 pb-2">
        <div className="flex items-center gap-2">
          <span className="font-semibold text-zinc-100">Approval Card</span>
          {badge && (
            <span className="rounded bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-medium text-amber-300 border border-amber-500/30">
              {badge}
            </span>
          )}
          <span className="text-zinc-400">{expiry}</span>
        </div>
        {onSelectConversation ? (
          <button
            type="button"
            className="text-indigo-400 hover:underline truncate max-w-[180px]"
            onClick={() => onSelectConversation(card.conversationId)}
            title={card.conversationId}
          >
            conv:{card.conversationId.slice(0, 8)}
          </button>
        ) : (
          <span className="text-zinc-500 font-mono">{card.conversationId.slice(0, 8)}</span>
        )}
      </div>

      <div className="space-y-3">
        {draft.requests.map((req) => {
          const project = projects.find((p) => p.id === req.projectId);
          const projectConvs = convsByProject[req.projectId] ?? [];
          const projectTemplates = templatesByProject[req.projectId] ?? [];
          const activeTemplate = projectTemplates.find((t) => t.name === req.templateName);
          const availableProfiles = activeTemplate?.roster?.length
            ? enabledProfiles.filter((p) => activeTemplate.roster!.includes(p.id))
            : enabledProfiles;
          const reqErrors = errors[req.id] ?? [];

          return (
            <div key={req.id} className="rounded border border-zinc-800 bg-zinc-950/60 p-2.5 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium text-zinc-100">
                  {project ? project.name : req.projectId}
                </span>
                <div className="flex items-center gap-1 rounded bg-zinc-900 p-0.5 border border-zinc-800">
                  <button
                    type="button"
                    className={`px-2 py-0.5 rounded text-[11px] ${
                      req.mode === 'new' ? 'bg-indigo-600 text-white' : 'text-zinc-400 hover:text-zinc-200'
                    }`}
                    onClick={() => setDraft((s) => editRequest(s, req.id, { mode: 'new' }))}
                  >
                    New
                  </button>
                  <button
                    type="button"
                    className={`px-2 py-0.5 rounded text-[11px] ${
                      req.mode === 'existing' ? 'bg-indigo-600 text-white' : 'text-zinc-400 hover:text-zinc-200'
                    }`}
                    onClick={() => setDraft((s) => editRequest(s, req.id, { mode: 'existing' }))}
                  >
                    Existing
                  </button>
                </div>
              </div>

              {req.mode === 'existing' && (
                <div>
                  <label className="block text-[11px] text-zinc-400 mb-1">Target conversation</label>
                  <select
                    className="w-full rounded border border-zinc-700 bg-zinc-900 px-2 py-1 text-xs text-zinc-100"
                    value={req.targetConversationId ?? ''}
                    onChange={(e) =>
                      setDraft((s) =>
                        editRequest(s, req.id, { targetConversationId: e.target.value || undefined }),
                      )
                    }
                  >
                    <option value="">Select conversation...</option>
                    {projectConvs.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.title || c.id.slice(0, 8)}
                      </option>
                    ))}
                  </select>
                </div>
              )}

              <div>
                <label className="block text-[11px] text-zinc-400 mb-1">Goal</label>
                <textarea
                  rows={2}
                  className="w-full rounded border border-zinc-700 bg-zinc-900 px-2 py-1 text-xs text-zinc-100"
                  value={req.goal}
                  onChange={(e) => setDraft((s) => editRequest(s, req.id, { goal: e.target.value }))}
                />
              </div>

              {req.intentQuote && (
                <blockquote className="border-l-2 border-zinc-700 pl-2 italic text-zinc-400">
                  “{req.intentQuote}”
                </blockquote>
              )}

              {req.pointers.length > 0 && (
                <ul className="list-disc list-inside text-[11px] text-zinc-400 space-y-0.5">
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

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                <div>
                  <label className="block text-[11px] text-zinc-400 mb-1">Template</label>
                  <select
                    className="w-full rounded border border-zinc-700 bg-zinc-900 px-2 py-1 text-xs text-zinc-100"
                    value={req.templateName ?? ''}
                    onChange={(e) =>
                      setDraft((s) =>
                        editRequest(s, req.id, {
                          templateName: e.target.value || undefined,
                        }),
                      )
                    }
                  >
                    <option value="">None</option>
                    {projectTemplates.map((t) => (
                      <option key={t.name} value={t.name}>
                        {t.name}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-[11px] text-zinc-400 mb-1">Model</label>
                  <select
                    className="w-full rounded border border-zinc-700 bg-zinc-900 px-2 py-1 text-xs text-zinc-100"
                    value={req.profileId}
                    onChange={(e) =>
                      setDraft((s) => editRequest(s, req.id, { profileId: e.target.value }))
                    }
                  >
                    <option value="">Select model...</option>
                    {availableProfiles.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.label || p.id}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-[11px] text-zinc-400 mb-1">Designation</label>
                  <select
                    className="w-full rounded border border-zinc-700 bg-zinc-900 px-2 py-1 text-xs text-zinc-100"
                    value={req.designation ?? ''}
                    onChange={(e) =>
                      setDraft((s) =>
                        editRequest(s, req.id, { designation: e.target.value || undefined }),
                      )
                    }
                  >
                    {DESIGNATIONS.map((d) => (
                      <option key={d} value={d}>
                        {d || 'None'}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <label className="flex items-center gap-2 text-[11px] text-zinc-300">
                <input
                  type="checkbox"
                  disabled={!req.templateName}
                  checked={req.delegation}
                  onChange={(e) =>
                    setDraft((s) => editRequest(s, req.id, { delegation: e.target.checked }))
                  }
                />
                <span>Allow delegation</span>
              </label>

              {req.rationale && (
                <details className="text-[11px] text-zinc-400">
                  <summary className="cursor-pointer hover:text-zinc-200">Rationale</summary>
                  <p className="mt-1 whitespace-pre-wrap">{req.rationale}</p>
                </details>
              )}

              {reqErrors.length > 0 && (
                <ul className="text-[11px] text-rose-400 space-y-0.5">
                  {reqErrors.map((err, i) => (
                    <li key={i}>{err}</li>
                  ))}
                </ul>
              )}
            </div>
          );
        })}
      </div>

      {decisionMsg && (
        <div className="rounded border border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5 text-amber-200">
          {decisionMsg}
        </div>
      )}
      {errorMsg && (
        <div className="rounded border border-rose-500/40 bg-rose-500/10 px-2.5 py-1.5 text-rose-200">
          {errorMsg}
        </div>
      )}

      <div className="flex items-center justify-end gap-2 pt-1">
        <button
          type="button"
          disabled={busy}
          onClick={handleReject}
          className="rounded border border-zinc-700 bg-zinc-800 px-3 py-1 text-xs text-zinc-200 hover:bg-zinc-700 disabled:opacity-50"
        >
          Reject
        </button>
        <button
          type="button"
          disabled={busy || hasErrors}
          onClick={handleApprove}
          className="rounded bg-indigo-600 px-3 py-1 text-xs font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
        >
          {busy ? 'Working...' : 'Approve'}
        </button>
      </div>
    </div>
  );
}
