import type { Database } from 'better-sqlite3';
import {
  SUPER_COMPACT_AT_TOKENS,
  SUPER_IDLE_RESET_MS,
  type SessionMeta,
} from '@tierwyn/shared';
import { lastSessionForConversation } from '../repositories/sessions.js';
import { listEventsForConversation } from '../repositories/events.js';
import { getCompactionSettings } from '../repositories/settings.js';
import { buildTranscript } from '../compaction/transcript.js';
import { estimateTokens } from '../compaction/tokenizer.js';

export type SuperResumeReason = 'first' | 'idle' | 'budget' | 'flowing';

export interface SuperResumeDecision {
  override: 'fresh' | 'summary' | undefined;
  reason: SuperResumeReason;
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

export function decideSuperResume(
  db: Database,
  i: {
    conversationId: string;
    excludeSessionId?: string;
    now: number;
    /** Per-Super idle reset threshold in minutes (0 = always fresh). Defaults to SUPER_IDLE_RESET_MS / 60_000. */
    idleResetMinutes?: number;
    contextWindowFor: (profileId: string | undefined) => number | undefined;
    estimate?: (t: string) => number;
  },
): SuperResumeDecision {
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
  if (occupancy >= SUPER_COMPACT_AT_TOKENS) {
    const compactionEnabled = getCompactionSettings(db).compactionEnabled;
    return {
      override: compactionEnabled ? 'summary' : 'fresh',
      reason: 'budget',
      occupancy,
    };
  }

  return { override: undefined, reason: 'flowing', occupancy };
}
