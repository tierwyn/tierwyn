import type { Database } from 'better-sqlite3';
import {
  SUPER_COMPACT_AT_TOKENS,
  SUPER_IDLE_RESET_MS,
  type HandoffOverride,
  type SessionMeta,
} from '@tierwyn/shared';
import { lastSessionForConversation } from '../repositories/sessions.js';
import { listEventsForConversation } from '../repositories/events.js';
import { getCompactionSettings } from '../repositories/settings.js';
import { buildTranscript } from '../compaction/transcript.js';
import { estimateTokens } from '../compaction/tokenizer.js';

export type InboxResumeReason = 'first' | 'idle' | 'budget' | 'flowing';

export interface InboxResumeDecision {
  override: 'fresh' | 'summary' | undefined;
  reason: InboxResumeReason;
  occupancy?: number;
}

export function superOccupancyTokens(
  db: Database,
  last: SessionMeta,
  contextWindow: number | undefined,
  estimate?: (t: string) => number,
): number {
  if (
    typeof last.contextWindowPct === 'number'
    && Number.isFinite(last.contextWindowPct)
    && typeof contextWindow === 'number'
    && Number.isFinite(contextWindow)
    && contextWindow > 0
  ) {
    return Math.round((last.contextWindowPct / 100) * contextWindow);
  }

  let sessionIds: Set<string>;
  if (last.nativeSessionId) {
    const rows = db.prepare(
      'SELECT id FROM sessions WHERE conversation_id = ? AND native_session_id = ?',
    ).all(last.conversationId, last.nativeSessionId) as { id: string }[];
    sessionIds = new Set(rows.map((r) => r.id));
    sessionIds.add(last.id);
  } else {
    sessionIds = new Set([last.id]);
  }

  const events = listEventsForConversation(db, last.conversationId)
    .filter((e) => sessionIds.has(e.sessionId));
  const transcript = buildTranscript(events, { maxTokens: Number.MAX_SAFE_INTEGER });
  return estimateTokens(transcript, estimate);
}

export function decideInboxResume(
  db: Database,
  i: {
    conversationId: string;
    excludeSessionId?: string;
    now: number;
    /** Per-inbox idle reset threshold in minutes (0 = always fresh). Defaults to SUPER_IDLE_RESET_MS / 60_000. */
    idleResetMinutes?: number;
    /** Occupancy threshold in tokens at/above which the next turn compacts. Defaults to SUPER_COMPACT_AT_TOKENS. */
    compactAtTokens?: number;
    contextWindowFor: (profileId: string | undefined) => number | undefined;
    estimate?: (t: string) => number;
  },
): InboxResumeDecision {
  const last = lastSessionForConversation(db, i.conversationId, { excludeId: i.excludeSessionId });
  if (!last) {
    return { override: 'fresh', reason: 'first' };
  }

  const idleResetMs = i.idleResetMinutes !== undefined
    ? Math.max(0, i.idleResetMinutes) * 60_000
    : SUPER_IDLE_RESET_MS;

  if (idleResetMs === 0) {
    return { override: 'fresh', reason: 'idle' };
  }

  const row = i.excludeSessionId
    ? db.prepare(
      `SELECT MAX(e.ts) AS last_ts
         FROM events e
         JOIN sessions s ON s.id = e.session_id
        WHERE s.conversation_id = ?
          AND e.session_id != ?`,
    ).get(i.conversationId, i.excludeSessionId) as { last_ts: number | null } | undefined
    : db.prepare(
      `SELECT MAX(e.ts) AS last_ts
         FROM events e
         JOIN sessions s ON s.id = e.session_id
        WHERE s.conversation_id = ?`,
    ).get(i.conversationId) as { last_ts: number | null } | undefined;

  const lastActivity = row?.last_ts ?? last.updatedAt;
  if (i.now - lastActivity >= idleResetMs) {
    return { override: 'fresh', reason: 'idle' };
  }

  const occupancy = superOccupancyTokens(
    db,
    last,
    i.contextWindowFor(last.agentModelId),
    i.estimate,
  );
  const compactAt = typeof i.compactAtTokens === 'number'
    && Number.isFinite(i.compactAtTokens)
    && i.compactAtTokens > 0
    ? i.compactAtTokens
    : SUPER_COMPACT_AT_TOKENS;
  if (occupancy >= compactAt) {
    const compactionEnabled = getCompactionSettings(db).compactionEnabled;
    return {
      override: compactionEnabled ? 'summary' : 'fresh',
      reason: 'budget',
      occupancy,
    };
  }

  return { override: undefined, reason: 'flowing', occupancy };
}

/**
 * Resolve the effective handoff override for an isolated Private Assistant inbox.
 * - Explicit caller override always wins.
 * - After idle reset or on first turn: `'fresh'` (even on cross-agent switch).
 * - Inside idle window (`flowing`/`budget`): if switching agent type, automatically
 *   force `'summary'` (no interactive handoff modal); otherwise follow `decision.override`.
 */
export function resolveIsolatedResumeOverride(opts: {
  explicitOverride: HandoffOverride | undefined;
  decision: InboxResumeDecision;
  incomingAgent: string;
  lastSessionAgent: string | undefined;
}): HandoffOverride | undefined {
  if (opts.explicitOverride) return opts.explicitOverride;
  if (opts.decision.reason === 'first' || opts.decision.reason === 'idle') {
    return opts.decision.override;
  }
  if (opts.lastSessionAgent && opts.lastSessionAgent !== opts.incomingAgent) {
    return 'summary';
  }
  return opts.decision.override;
}
