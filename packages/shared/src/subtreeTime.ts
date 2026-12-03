export interface SubtreeTimeNode {
  conversationId: string;
  parentConversationId: string | null; // null only for the root
  title: string;
  depth: number; // 0 = root
  workedMs: number; // Σ per-turn elapsed, this node only
  turns: number;
  lastEventTs: number | null;
}

export interface SubtreeTimeSummary {
  rootConversationId: string;
  selfMs: number; // root's own workedMs (not window-limited)
  descendantsMs: number; // Σ workedMs of nodes with depth > 0
  totalMs: number; // selfMs + descendantsMs
  descendantCount: number; // nodes.length − 1 (kept, not omitted)
  truncated: boolean;
  omittedCount: number;
  nodes: SubtreeTimeNode[]; // root first, then breadth-first
  computedAt: number;
}

export type TimelineTurnStatus = 'done' | 'error' | 'interrupted' | 'running';

export interface TimelineTurn {
  index: number;          // 1-based within the conversation
  startTs: number;        // prompt event ts
  endTs: number;          // settle ts or last event ts (client extends running turns to now)
  workedMs: number;       // same formula as SubtreeTimeNode.workedMs
  status: TimelineTurnStatus;
  modelLabel: string | null;
  waits: [number, number][]; // interaction_request → resolved (open wait: end = endTs)
}

export interface SubtreeTimelineNode extends SubtreeTimeNode {
  description: string | null;
  designation: string | null;
  spawnRole: string | null;      // spawn_edges.role
  spawnedAt: number | null;      // spawn_edges.created_at
  agentType: string | null;      // agents.type of latest session
  modelLabel: string | null;     // agent_models.label of latest session
  timelineTurns: TimelineTurn[];
  /** True when this node kept only the newest 2000 turns. */
  turnsTruncated?: boolean;
}

export interface SubtreeTimeline extends Omit<SubtreeTimeSummary, 'nodes'> {
  nodes: SubtreeTimelineNode[];
  startTs: number | null;        // min turn start in tree
  endTs: number | null;          // max turn end in tree
}
