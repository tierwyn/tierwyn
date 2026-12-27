import {
  DONE_WHEN_MAX_CHARS,
  NOTES_MAX_CHARS,
  type SuperCardDto,
  type WorkRequestDraft,
  type WorkRequestDto,
} from '@tierwyn/shared';

export interface CardDraftState {
  requests: (WorkRequestDraft & { id: string; dirty: boolean })[];
  sharedNotes?: string;
  sharedDirty?: boolean;
  /** Revision the operator's unsaved edits started from. */
  baseRevision?: number;
  /** The operator reordered or removed steps. */
  orderDirty?: boolean;
}

export function initDraft(card: SuperCardDto): CardDraftState {
  return {
    requests: card.requests.map((r) => ({
      id: r.id,
      projectId: r.projectId,
      mode: r.mode,
      targetConversationId: r.targetConversationId,
      goal: r.goal,
      intentQuote: r.intentQuote,
      pointers: r.pointers,
      templateName: r.templateName,
      profileId: r.profileId,
      designation: r.designation,
      delegation: r.delegation,
      rationale: r.rationale,
      doneWhen: r.doneWhen,
      notes: r.notes,
      pauseAfter: r.pauseAfter,
      dirty: false,
    })),
    sharedNotes: card.sharedNotes,
    baseRevision: card.revision,
  };
}

export type DraftRequest = CardDraftState['requests'][number];

/** PATCH body: JSON.stringify drops `undefined`, so cleared fields must be `null`. */
export type WorkRequestEditPatch = Omit<Partial<WorkRequestDraft>, 'templateName' | 'designation'> & {
  templateName?: string | null;
  designation?: string | null;
};

export function requestUsesTemplate(req: { mode: 'new' | 'existing' }): boolean {
  return req.mode === 'new';
}

export function refreshDraft(prev: CardDraftState, card: SuperCardDto): CardDraftState {
  const next = initDraft(card);
  // A dirty row is kept whole, and requestPatch sends all of it: what is shown is what is approved.
  const dirty = new Map(prev.requests.filter((r) => r.dirty).map((r) => [r.id, r]));
  let requests = next.requests.map((r) => dirty.get(r.id) ?? r);
  if (prev.orderDirty) {
    const byId = new Map(requests.map((r) => [r.id, r]));
    requests = prev.requests.flatMap((r) => byId.get(r.id) ?? []);
  }
  return {
    requests,
    sharedNotes: prev.sharedDirty ? prev.sharedNotes : next.sharedNotes,
    sharedDirty: prev.sharedDirty,
    orderDirty: prev.orderDirty,
    baseRevision: (prev.sharedDirty || prev.orderDirty || dirty.size > 0) && prev.baseRevision !== undefined
      ? prev.baseRevision
      : card.revision,
  };
}

export function moveStep(s: CardDraftState, id: string, by: -1 | 1): CardDraftState {
  const i = s.requests.findIndex((r) => r.id === id);
  const j = i + by;
  if (i < 0 || j < 0 || j >= s.requests.length) return s;
  const requests = [...s.requests];
  [requests[i], requests[j]] = [requests[j]!, requests[i]!];
  return { ...s, requests, orderDirty: true };
}

export function removeStep(s: CardDraftState, id: string): CardDraftState {
  if (s.requests.length < 2) return s;
  return { ...s, requests: s.requests.filter((r) => r.id !== id), orderDirty: true };
}

/** The latest step that has started (mirrors the server's `currentStep`). */
export function currentStep(card: SuperCardDto): WorkRequestDto | undefined {
  return [...card.requests].reverse()
    .find((r) => r.status === 'open' || r.status === 'stuck' || r.status === 'settled');
}

const PLAN_VISIBLE_MS = 24 * 3600_000;

/** Cards shown in the Coordinator chat: pending ones, and approved plans until a day after they end. */
export function cardVisible(card: SuperCardDto, now: number): boolean {
  if (card.status === 'proposed') return true;
  if (card.status !== 'approved' || !card.planState) return false;
  if (card.planState === 'running' || card.planState === 'paused') return true;
  const ended = Math.max(card.createdAt, ...card.requests.map((r) => r.settledAt ?? 0));
  return now - ended < PLAN_VISIBLE_MS;
}

export function requestPatch(req: DraftRequest): WorkRequestEditPatch {
  const usesTemplate = requestUsesTemplate(req);
  return {
    mode: req.mode,
    targetConversationId: req.targetConversationId,
    goal: req.goal,
    templateName: usesTemplate && req.templateName ? req.templateName : null,
    profileId: req.profileId,
    designation: req.designation || null,
    delegation: usesTemplate ? req.delegation : false,
    doneWhen: req.doneWhen ?? '',
    notes: req.notes ?? '',
    pauseAfter: req.pauseAfter === true,
  };
}

export function editRequest(
  s: CardDraftState,
  id: string,
  patch: Partial<WorkRequestDraft>,
): CardDraftState {
  return {
    ...s,
    requests: s.requests.map((req) => {
      if (req.id !== id) return req;
      const next = { ...req, ...patch, dirty: true };
      if (patch.mode === 'new') {
        next.targetConversationId = undefined;
      }
      if ('templateName' in patch) {
        if (!patch.templateName) {
          next.templateName = undefined;
          next.delegation = false;
        } else if (!req.templateName && patch.delegation === undefined) {
          next.delegation = true;
        }
      }
      return next;
    }),
  };
}

export function countWords(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).length;
}

export function draftErrors(s: CardDraftState, ordered = false): Record<string, string[]> {
  const errors: Record<string, string[]> = {};
  for (const req of s.requests) {
    const reqErrs: string[] = [];
    const words = countWords(req.goal);
    if (words === 0) {
      reqErrs.push('Goal is required');
    } else if (words > 40) {
      reqErrs.push(`Goal must be ≤ 40 words (currently ${words})`);
    }
    if (req.mode === 'existing' && !req.targetConversationId) {
      reqErrs.push('Target conversation is required for existing mode');
    }
    if (!req.profileId) {
      reqErrs.push('Model profile is required');
    }
    const doneWhen = req.doneWhen ?? '';
    if (ordered && s.requests.length > 1 && !doneWhen.trim()) {
      reqErrs.push('“Done when” is required for a plan step');
    }
    if (doneWhen.length > DONE_WHEN_MAX_CHARS) reqErrs.push(`“Done when” must be ≤ ${DONE_WHEN_MAX_CHARS} characters`);
    if ((req.notes?.length ?? 0) > NOTES_MAX_CHARS) reqErrs.push(`Notes must be ≤ ${NOTES_MAX_CHARS} characters`);
    if (reqErrs.length > 0) {
      errors[req.id] = reqErrs;
    }
  }
  if ((s.sharedNotes?.length ?? 0) > NOTES_MAX_CHARS) {
    errors.shared = [`Shared notes must be ≤ ${NOTES_MAX_CHARS} characters`];
  }
  return errors;
}

export function cardBadge(card: SuperCardDto): 'Coordinator proposed' | null {
  return card.origin === 'super_proposed' ? 'Coordinator proposed' : null;
}

export function expiresInLabel(expiresAt: number, now: number): string {
  const diffMs = expiresAt - now;
  if (diffMs <= 0) return 'expired';
  const totalMinutes = Math.floor(diffMs / 60_000);
  if (totalMinutes < 60) {
    return `${Math.max(1, totalMinutes)}m left`;
  }
  const hours = Math.floor(totalMinutes / 60);
  return `${hours}h left`;
}
