import type { SuperCardDto, WorkRequestDraft } from '@tierwyn/shared';

export interface CardDraftState {
  requests: (WorkRequestDraft & { id: string; dirty: boolean })[];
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
      dirty: false,
    })),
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
  const dirty = new Map(prev.requests.filter((r) => r.dirty).map((r) => [r.id, r]));
  if (dirty.size === 0) return next;
  return {
    requests: next.requests.map((r) => dirty.get(r.id) ?? r),
  };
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
  };
}

export function editRequest(
  s: CardDraftState,
  id: string,
  patch: Partial<WorkRequestDraft>,
): CardDraftState {
  return {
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

export function draftErrors(s: CardDraftState): Record<string, string[]> {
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
    if (reqErrs.length > 0) {
      errors[req.id] = reqErrs;
    }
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
