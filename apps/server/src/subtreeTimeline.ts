import type { Database, Statement } from 'better-sqlite3';
import type {
  SubtreeTimeline,
  SubtreeTimelineNode,
  TimelineTurn,
  TimelineTurnStatus,
} from '@tierwyn/shared';
import { computeSubtreeTime, getStatements, MAX_NODES } from './subtreeTime.js';

const CACHE_MAX = 20_000;
const MAX_TURNS_PER_NODE = 2000;

interface TurnCacheEntry {
  sig: string;
  turns: Omit<TimelineTurn, 'index'>[];
}

interface NodeMetaRow {
  id: string;
  description: string | null;
  designation: string | null;
  spawn_role: string | null;
  spawned_at: number | null;
}

interface SessionAgentRow {
  conversation_id: string;
  agent_type: string | null;
  model_label: string | null;
  updated_at: number;
  created_at: number;
}

interface SessionModelRow {
  id: string;
  model_label: string | null;
}

interface TurnScanRow {
  turn: number;
  start_ts: number;
  last_ts: number;
  settle_ts: number | null;
  last_status_key: string | null;
  worked_ms: number;
}

interface WaitRow {
  ts: number;
  seq: number;
  type: string;
}

interface Prepared {
  nodeMetaStmt: Statement<[string], NodeMetaRow>;
  sessionAgentStmt: Statement<[string], SessionAgentRow>;
  sessionModelStmt: Statement<[string], SessionModelRow>;
  turnScanStmt: Statement<[string], TurnScanRow>;
  waitStmt: Statement<[string], WaitRow>;
}

const dbStmts = new WeakMap<Database, Prepared>();
const turnCache = new Map<string, TurnCacheEntry>();
const inflight = new Map<string, Promise<SubtreeTimeline>>();

/** Exported for tests. */
export function _resetSubtreeTimelineCache(): void {
  turnCache.clear();
  inflight.clear();
}

function getTimelineStatements(db: Database): Prepared {
  let stmts = dbStmts.get(db);
  if (!stmts) {
    stmts = {
      nodeMetaStmt: db.prepare(`
        SELECT c.id, c.description, c.designation,
               e.role AS spawn_role, e.created_at AS spawned_at
          FROM conversations c
          LEFT JOIN spawn_edges e ON e.child_conversation_id = c.id
         WHERE c.id IN (SELECT value FROM json_each(?))
      `) as Statement<[string], NodeMetaRow>,
      sessionAgentStmt: db.prepare(`
        SELECT s.conversation_id, a.type AS agent_type, m.label AS model_label,
               s.updated_at, s.created_at
          FROM sessions s
          LEFT JOIN agents a ON a.id = s.agent_id
          LEFT JOIN agent_models m ON m.id = s.agent_model_id
         WHERE s.conversation_id IN (SELECT value FROM json_each(?))
         ORDER BY s.updated_at DESC, s.created_at DESC, s.rowid DESC
      `) as Statement<[string], SessionAgentRow>,
      sessionModelStmt: db.prepare(`
        SELECT s.id, m.label AS model_label
          FROM sessions s
          LEFT JOIN agent_models m ON m.id = s.agent_model_id
         WHERE s.id IN (SELECT value FROM json_each(?))
      `) as Statement<[string], SessionModelRow>,
      turnScanStmt: db.prepare(`
        SELECT turn,
               MIN(ts) AS start_ts,
               MAX(ts) AS last_ts,
               MIN(CASE WHEN settled = 1 THEN ts END) AS settle_ts,
               -- first settling status decides (a late park 'idle' must not mask an 'error')
               MIN(CASE WHEN settled = 1
                        THEN printf('%020d:%010d:%s', ts, seq, status_val) END) AS last_status_key,
               COALESCE(SUM(CASE WHEN pending <= 0 AND settled = 0 THEN MAX(next_ts - ts, 0) ELSE 0 END), 0) AS worked_ms
          FROM (
            SELECT ts, seq, turn, settled, status_val,
                   LEAD(ts) OVER (PARTITION BY turn ORDER BY ts, seq) AS next_ts,
                   SUM(CASE type WHEN 'interaction_request' THEN 1 WHEN 'interaction_resolved' THEN -1 ELSE 0 END)
                     OVER (PARTITION BY turn ORDER BY ts, seq ROWS UNBOUNDED PRECEDING) AS pending
              FROM (
                SELECT e.ts, e.seq, e.type,
                       CASE WHEN e.type = 'status' AND json_valid(e.payload)
                                 AND json_extract(e.payload, '$.status') IN ('done', 'error', 'idle')
                            THEN 1 ELSE 0 END AS settled,
                       CASE WHEN e.type = 'status' AND json_valid(e.payload)
                            THEN json_extract(e.payload, '$.status') ELSE NULL END AS status_val,
                       SUM(e.type = 'prompt') OVER (ORDER BY e.ts, e.seq ROWS UNBOUNDED PRECEDING) AS turn
                  FROM events e WHERE e.session_id = ? AND e.type != 'helper'
              )
             WHERE turn > 0
          )
         GROUP BY turn
         ORDER BY turn
      `) as Statement<[string], TurnScanRow>,
      waitStmt: db.prepare(`
        SELECT ts, seq, type FROM events
         WHERE session_id = ? AND type IN ('interaction_request', 'interaction_resolved')
         ORDER BY ts, seq
      `) as Statement<[string], WaitRow>,
    };
    dbStmts.set(db, stmts);
  }
  return stmts;
}

function statusFromKey(key: string | null): TimelineTurnStatus {
  if (!key) return 'interrupted';
  const lastColon = key.lastIndexOf(':');
  const value = lastColon >= 0 ? key.slice(lastColon + 1) : key;
  if (value === 'error') return 'error';
  if (value === 'done' || value === 'idle') return 'done';
  return 'interrupted';
}

function pairWaits(rows: WaitRow[]): Array<{ start: number; end: number | null }> {
  const stack: number[] = [];
  const pairs: Array<{ start: number; end: number | null }> = [];
  for (const row of rows) {
    if (row.type === 'interaction_request') {
      stack.push(row.ts);
    } else if (row.type === 'interaction_resolved' && stack.length > 0) {
      const start = stack.pop()!;
      pairs.push({ start, end: row.ts });
    }
  }
  for (const start of stack) {
    pairs.push({ start, end: null });
  }
  return pairs;
}

function waitsForTurn(
  pairs: Array<{ start: number; end: number | null }>,
  startTs: number,
  endTs: number,
): [number, number][] {
  const out: [number, number][] = [];
  for (const p of pairs) {
    if (p.start < startTs || p.start > endTs) continue;
    const end = Math.min(p.end ?? endTs, endTs);
    if (end > p.start) out.push([p.start, end]);
  }
  return out;
}

function rememberTurnCache(sessionId: string, entry: TurnCacheEntry): void {
  turnCache.delete(sessionId);
  turnCache.set(sessionId, entry);
  while (turnCache.size > CACHE_MAX) {
    const oldest = turnCache.keys().next().value;
    if (oldest !== undefined) turnCache.delete(oldest);
    else break;
  }
}

async function scanSessionTurns(
  stmts: Prepared,
  sessionId: string,
  sig: string,
  modelLabel: string | null,
): Promise<Omit<TimelineTurn, 'index'>[]> {
  const cached = turnCache.get(sessionId);
  if (cached && cached.sig === sig) {
    turnCache.delete(sessionId);
    turnCache.set(sessionId, cached);
    return cached.turns;
  }

  const rows = stmts.turnScanStmt.all(sessionId);
  const waitPairs = pairWaits(stmts.waitStmt.all(sessionId));
  const turns: Omit<TimelineTurn, 'index'>[] = rows.map((row) => {
    const startTs = Number(row.start_ts) || 0;
    const lastTs = Number(row.last_ts) || startTs;
    const settleTs = row.settle_ts == null ? null : Number(row.settle_ts);
    const endTs = settleTs ?? lastTs;
    return {
      startTs,
      endTs,
      workedMs: Number(row.worked_ms) || 0,
      status: statusFromKey(row.last_status_key),
      modelLabel,
      waits: waitsForTurn(waitPairs, startTs, endTs),
    };
  });

  rememberTurnCache(sessionId, { sig, turns });
  await new Promise<void>((resolve) => setImmediate(resolve));
  return turns;
}

export function computeSubtreeTimeline(
  db: Database,
  rootId: string,
  options?: { maxNodes?: number },
): Promise<SubtreeTimeline> {
  const maxNodes = options?.maxNodes ?? MAX_NODES;
  const inflightKey = `${rootId}:${maxNodes}`;
  const existing = inflight.get(inflightKey);
  if (existing) return existing;

  const promise = (async () => {
    const summary = await computeSubtreeTime(db, rootId, { maxNodes });
    if (summary.nodes.length === 0) {
      return {
        ...summary,
        nodes: [],
        startTs: null,
        endTs: null,
      };
    }

    const stmts = getTimelineStatements(db);
    const { sessionsStmt } = getStatements(db);
    const keptIds = summary.nodes.map((n) => n.conversationId);
    const idsJson = JSON.stringify(keptIds);

    const metaById = new Map<string, NodeMetaRow>();
    for (const row of stmts.nodeMetaStmt.all(idsJson)) {
      metaById.set(row.id, row);
    }

    const agentByConv = new Map<string, { agentType: string | null; modelLabel: string | null }>();
    for (const row of stmts.sessionAgentStmt.all(idsJson)) {
      if (agentByConv.has(row.conversation_id)) continue;
      agentByConv.set(row.conversation_id, {
        agentType: row.agent_type,
        modelLabel: row.model_label,
      });
    }

    const sessionRows = sessionsStmt.all(idsJson);
    const sessionIds = sessionRows.map((s) => s.id);
    const modelBySession = new Map<string, string | null>();
    if (sessionIds.length > 0) {
      for (const row of stmts.sessionModelStmt.all(JSON.stringify(sessionIds))) {
        modelBySession.set(row.id, row.model_label);
      }
    }

    const turnsByConv = new Map<string, Omit<TimelineTurn, 'index'>[]>();

    for (const s of sessionRows) {
      const sig = `${s.n}:${s.max_ts}`;
      const sessionTurns = await scanSessionTurns(
        stmts,
        s.id,
        sig,
        modelBySession.get(s.id) ?? null,
      );
      const list = turnsByConv.get(s.conversation_id) ?? [];
      for (const t of sessionTurns) list.push(t);
      turnsByConv.set(s.conversation_id, list);
    }

    let treeStart: number | null = null;
    let treeEnd: number | null = null;

    const nodes: SubtreeTimelineNode[] = summary.nodes.map((node) => {
      const meta = metaById.get(node.conversationId);
      const agent = agentByConv.get(node.conversationId);
      const rawTurns = (turnsByConv.get(node.conversationId) ?? [])
        .slice()
        .sort((a, b) => a.startTs - b.startTs || a.endTs - b.endTs);
      const truncated = rawTurns.length > MAX_TURNS_PER_NODE;
      const kept = truncated ? rawTurns.slice(-MAX_TURNS_PER_NODE) : rawTurns;
      const timelineTurns: TimelineTurn[] = kept.map((t, i) => ({
        ...t,
        index: i + 1,
      }));
      for (const t of timelineTurns) {
        treeStart = treeStart == null ? t.startTs : Math.min(treeStart, t.startTs);
        treeEnd = treeEnd == null ? t.endTs : Math.max(treeEnd, t.endTs);
      }
      return {
        ...node,
        description: meta?.description ?? null,
        designation: meta?.designation ?? null,
        spawnRole: meta?.spawn_role ?? null,
        spawnedAt: meta?.spawned_at ?? null,
        agentType: agent?.agentType ?? null,
        modelLabel: agent?.modelLabel ?? null,
        timelineTurns,
        ...(truncated ? { turnsTruncated: true } : {}),
      };
    });

    return {
      ...summary,
      nodes,
      startTs: treeStart,
      endTs: treeEnd,
    };
  })();

  inflight.set(inflightKey, promise);
  promise
    .finally(() => {
      inflight.delete(inflightKey);
    })
    .catch(() => {});
  return promise;
}
