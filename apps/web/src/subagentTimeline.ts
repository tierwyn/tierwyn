import { formatElapsedMs, type SubtreeTimeline, type SubtreeTimelineNode, type TimelineTurn, type TimelineTurnStatus } from '@tierwyn/shared';

export const TL_GAP_W = 36;
export const TL_MIN_BAR_PX = 6;
export const TL_TICK_MIN_PX = 96;
const FIVE_MIN_MS = 5 * 60 * 1000;

export const TICK_LADDER_MS = [
  5_000, 10_000, 15_000, 30_000,
  60_000, 120_000, 300_000, 600_000, 900_000, 1_800_000,
  3_600_000, 7_200_000, 14_400_000, 21_600_000, 43_200_000,
  86_400_000, 172_800_000, 604_800_000,
] as const;

const AGENT_TOKEN_BY_TYPE: Record<string, string> = {
  'claude-code': 'claude',
  cursor: 'cursor',
  codex: 'codex',
  antigravity: 'antigravity',
  'grok-build': 'grok',
  'grok-bot': 'grok',
  pi: 'pi',
  hermes: 'hermes',
  copilot: 'copilot',
};

const AGENT_PALETTE = ['claude', 'cursor', 'codex', 'antigravity', 'grok', 'pi', 'hermes', 'copilot'] as const;

export interface TimelineKpis {
  wallClockMs: number;
  wallStartTs: number | null;
  wallEndTs: number | null;
  descendantsMs: number;
  descendantsPrefix: string;
  totalMs: number;
  totalPrefix: string;
  parallelism: number | null;
  descendantCount: number;
  descendantCountLabel: string;
  subagentTurns: number;
  maxDepth: number;
  anyRunning: boolean;
  descendantRunning: boolean;
}

export function effectiveTurn(
  node: SubtreeTimelineNode,
  turn: TimelineTurn,
  now: number,
  runningIds: ReadonlySet<string>,
): TimelineTurn {
  const last = node.timelineTurns[node.timelineTurns.length - 1];
  const isLast = last != null && turn.index === last.index;
  if (!isLast || !runningIds.has(node.conversationId)) return turn;
  if (turn.status === 'interrupted' || turn.status === 'running') {
    return { ...turn, status: 'running', endTs: Math.max(turn.endTs, now) };
  }
  return turn;
}

export function timelineKpis(
  t: SubtreeTimeline,
  now: number,
  runningIds: ReadonlySet<string>,
): TimelineKpis {
  const descendantRunning = t.nodes.some((n) => n.depth > 0 && runningIds.has(n.conversationId));
  const anyRunning = t.nodes.some((n) => runningIds.has(n.conversationId));
  let start = t.startTs;
  let end = t.endTs;
  if (anyRunning) {
    end = end == null ? now : Math.max(end, now);
  }
  for (const node of t.nodes) {
    if (!runningIds.has(node.conversationId)) continue;
    const last = node.timelineTurns[node.timelineTurns.length - 1];
    if (!last) continue;
    const ext = effectiveTurn(node, last, now, runningIds);
    start = start == null ? ext.startTs : Math.min(start, ext.startTs);
    end = end == null ? ext.endTs : Math.max(end, ext.endTs);
  }
  const wallClockMs = start != null && end != null ? Math.max(0, end - start) : 0;
  let subagentTurns = 0;
  let maxAbsDepth = 0;
  for (const n of t.nodes) {
    if (n.depth > 0) subagentTurns += n.turns;
    if (n.depth > maxAbsDepth) maxAbsDepth = n.depth;
  }
  const rootDepth = t.nodes[0]?.depth ?? 0;
  const ge = descendantRunning ? '≥ ' : '';
  return {
    wallClockMs,
    wallStartTs: start,
    wallEndTs: end,
    descendantsMs: t.descendantsMs,
    descendantsPrefix: ge,
    totalMs: t.totalMs,
    totalPrefix: ge,
    parallelism: wallClockMs > 0 ? t.totalMs / wallClockMs : null,
    descendantCount: t.descendantCount,
    descendantCountLabel: t.truncated ? '500+' : String(t.descendantCount),
    subagentTurns,
    maxDepth: Math.max(0, maxAbsDepth - rootDepth),
    anyRunning,
    descendantRunning,
  };
}

export function treeOrder(nodes: SubtreeTimelineNode[]): SubtreeTimelineNode[] {
  const byParent = new Map<string | null, SubtreeTimelineNode[]>();
  for (const n of nodes) {
    const key = n.parentConversationId;
    const list = byParent.get(key) ?? [];
    list.push(n);
    byParent.set(key, list);
  }
  const out: SubtreeTimelineNode[] = [];
  const walk = (parentId: string | null) => {
    for (const child of byParent.get(parentId) ?? []) {
      out.push(child);
      walk(child.conversationId);
    }
  };
  walk(null);
  if (out.length === 0 && nodes.length > 0) {
    // Fallback if the root's parent id wasn't nulled.
    const ids = new Set(nodes.map((n) => n.conversationId));
    const roots = nodes.filter((n) => n.parentConversationId == null || !ids.has(n.parentConversationId));
    for (const r of roots) {
      out.push(r);
      walk(r.conversationId);
    }
  }
  return out;
}

export function directChildCount(nodes: readonly SubtreeTimelineNode[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const n of nodes) {
    if (!n.parentConversationId) continue;
    counts.set(n.parentConversationId, (counts.get(n.parentConversationId) ?? 0) + 1);
  }
  return counts;
}

export function descendantCounts(nodes: readonly SubtreeTimelineNode[]): Map<string, number> {
  const children = new Map<string, string[]>();
  for (const n of nodes) {
    if (!n.parentConversationId) continue;
    const list = children.get(n.parentConversationId) ?? [];
    list.push(n.conversationId);
    children.set(n.parentConversationId, list);
  }
  const memo = new Map<string, number>();
  const walk = (id: string): number => {
    const hit = memo.get(id);
    if (hit != null) return hit;
    const kids = children.get(id) ?? [];
    let total = kids.length;
    for (const k of kids) total += walk(k);
    memo.set(id, total);
    return total;
  };
  for (const n of nodes) walk(n.conversationId);
  return memo;
}

export function visibleNodes(
  ordered: readonly SubtreeTimelineNode[],
  collapsedIds: ReadonlySet<string>,
): SubtreeTimelineNode[] {
  const hidden = new Set<string>();
  const out: SubtreeTimelineNode[] = [];
  for (const n of ordered) {
    if (n.parentConversationId && hidden.has(n.parentConversationId)) {
      hidden.add(n.conversationId);
      continue;
    }
    out.push(n);
    if (collapsedIds.has(n.conversationId)) hidden.add(n.conversationId);
  }
  return out;
}

export function agentDotToken(agentType: string | null | undefined): string {
  if (!agentType) return 'other';
  const known = AGENT_TOKEN_BY_TYPE[agentType];
  if (known) return known;
  let h = 0;
  for (let i = 0; i < agentType.length; i++) {
    h = (Math.imul(h, 31) + agentType.charCodeAt(i)) | 0;
  }
  return AGENT_PALETTE[Math.abs(h) % AGENT_PALETTE.length];
}

export interface TimeSegment {
  kind: 'active' | 'gap';
  startTs: number;
  endTs: number;
  startPx: number;
  widthPx: number;
}

export interface TimeAxis {
  viewStart: number;
  viewEnd: number;
  trackWidthPx: number;
  compressed: boolean;
  segments: TimeSegment[];
  tsToPx: (ts: number) => number;
}

function mergeIntervals(intervals: Array<[number, number]>): Array<[number, number]> {
  if (intervals.length === 0) return [];
  const sorted = intervals
    .map(([a, b]) => (a <= b ? [a, b] as [number, number] : [b, a] as [number, number]))
    .sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  const out: Array<[number, number]> = [[sorted[0][0], sorted[0][1]]];
  for (let i = 1; i < sorted.length; i++) {
    const last = out[out.length - 1];
    const cur = sorted[i];
    if (cur[0] <= last[1]) last[1] = Math.max(last[1], cur[1]);
    else out.push([cur[0], cur[1]]);
  }
  return out;
}

function clipIntervals(intervals: Array<[number, number]>, viewStart: number, viewEnd: number): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (const [a, b] of intervals) {
    const start = Math.max(a, viewStart);
    const end = Math.min(b, viewEnd);
    if (end > start) out.push([start, end]);
  }
  return out;
}

function linearTsToPx(ts: number, viewStart: number, viewEnd: number, widthPx: number): number {
  const span = viewEnd - viewStart;
  if (span <= 0) return 0;
  return ((ts - viewStart) / span) * widthPx;
}

export function buildTimeAxis(
  intervals: Array<[number, number]>,
  viewStart: number,
  viewEnd: number,
  trackWidthPx: number,
  compressed: boolean,
  gapW = TL_GAP_W,
): TimeAxis {
  const width = Math.max(0, trackWidthPx);
  const span = viewEnd - viewStart;
  if (!compressed || span <= 0 || width <= 0) {
    const segments: TimeSegment[] = span > 0
      ? [{ kind: 'active', startTs: viewStart, endTs: viewEnd, startPx: 0, widthPx: width }]
      : [];
    return {
      viewStart,
      viewEnd,
      trackWidthPx: width,
      compressed: false,
      segments,
      tsToPx: (ts) => linearTsToPx(ts, viewStart, viewEnd, width),
    };
  }

  const merged = clipIntervals(mergeIntervals(intervals), viewStart, viewEnd);
  if (merged.length === 0) {
    return buildTimeAxis(intervals, viewStart, viewEnd, width, false, gapW);
  }

  let totalActive = 0;
  for (const [a, b] of merged) totalActive += b - a;
  const threshold = Math.max(FIVE_MIN_MS, 0.08 * totalActive);

  type Piece = { kind: 'active' | 'gap'; startTs: number; endTs: number; compress: boolean };
  const pieces: Piece[] = [];
  if (merged[0][0] > viewStart) {
    const g = merged[0][0] - viewStart;
    pieces.push({ kind: 'gap', startTs: viewStart, endTs: merged[0][0], compress: g > threshold });
  }
  for (let i = 0; i < merged.length; i++) {
    pieces.push({ kind: 'active', startTs: merged[i][0], endTs: merged[i][1], compress: false });
    if (i + 1 < merged.length) {
      const g = merged[i + 1][0] - merged[i][1];
      pieces.push({ kind: 'gap', startTs: merged[i][1], endTs: merged[i + 1][0], compress: g > threshold });
    }
  }
  const lastEnd = merged[merged.length - 1][1];
  if (lastEnd < viewEnd) {
    const g = viewEnd - lastEnd;
    pieces.push({ kind: 'gap', startTs: lastEnd, endTs: viewEnd, compress: g > threshold });
  }

  const compressedGaps = pieces.filter((p) => p.kind === 'gap' && p.compress);
  if (compressedGaps.length === 0) {
    return buildTimeAxis(intervals, viewStart, viewEnd, width, false, gapW);
  }

  const gapPxTotal = compressedGaps.length * gapW;
  const remain = Math.max(0, width - gapPxTotal);
  let linearMs = 0;
  for (const p of pieces) {
    if (!(p.kind === 'gap' && p.compress)) linearMs += p.endTs - p.startTs;
  }

  const segments: TimeSegment[] = [];
  let cursor = 0;
  for (const p of pieces) {
    const dur = p.endTs - p.startTs;
    const w = p.kind === 'gap' && p.compress
      ? gapW
      : linearMs > 0 ? (dur / linearMs) * remain : 0;
    segments.push({ kind: p.kind, startTs: p.startTs, endTs: p.endTs, startPx: cursor, widthPx: w });
    cursor += w;
  }

  const tsToPx = (ts: number): number => {
    if (ts <= viewStart) return 0;
    if (ts >= viewEnd) return width;
    for (const seg of segments) {
      if (ts < seg.startTs) return seg.startPx;
      if (ts <= seg.endTs) {
        const d = seg.endTs - seg.startTs;
        if (d <= 0) return seg.startPx;
        return seg.startPx + ((ts - seg.startTs) / d) * seg.widthPx;
      }
    }
    return width;
  };

  return {
    viewStart,
    viewEnd,
    trackWidthPx: width,
    compressed: true,
    segments,
    tsToPx,
  };
}

export interface WaitLayout {
  leftPct: number;
  widthPct: number;
}

export interface BarLayout {
  conversationId: string;
  turnIndex: number;
  leftPct: number;
  widthPct: number;
  leftPx: number;
  widthPx: number;
  status: TimelineTurnStatus;
  waits: WaitLayout[];
}

export function layoutBars(
  timeline: SubtreeTimeline,
  viewStart: number,
  viewEnd: number,
  widthPx: number,
  now: number,
  runningIds: ReadonlySet<string>,
  opts?: { compressed?: boolean; visibleIds?: ReadonlySet<string> },
): { axis: TimeAxis; bars: BarLayout[] } {
  const visible = opts?.visibleIds;
  const intervals: Array<[number, number]> = [];
  for (const node of timeline.nodes) {
    if (visible && !visible.has(node.conversationId)) continue;
    for (const turn of node.timelineTurns) {
      const t = effectiveTurn(node, turn, now, runningIds);
      intervals.push([t.startTs, t.endTs]);
    }
  }
  const axis = buildTimeAxis(intervals, viewStart, viewEnd, widthPx, opts?.compressed === true);
  const bars: BarLayout[] = [];
  const w = Math.max(axis.trackWidthPx, 1);
  for (const node of timeline.nodes) {
    if (visible && !visible.has(node.conversationId)) continue;
    for (const turn of node.timelineTurns) {
      const t = effectiveTurn(node, turn, now, runningIds);
      let leftPx = axis.tsToPx(t.startTs);
      let rightPx = axis.tsToPx(t.endTs);
      if (rightPx < leftPx) {
        const tmp = leftPx;
        leftPx = rightPx;
        rightPx = tmp;
      }
      let widthBar = Math.max(TL_MIN_BAR_PX, rightPx - leftPx);
      if (leftPx + widthBar > axis.trackWidthPx) {
        leftPx = Math.max(0, axis.trackWidthPx - widthBar);
      }
      const waits: WaitLayout[] = t.waits.map(([a, b]) => {
        const wl = axis.tsToPx(a) - leftPx;
        const wr = axis.tsToPx(b) - leftPx;
        const ww = Math.max(0, wr - wl);
        return { leftPct: widthBar > 0 ? (wl / widthBar) * 100 : 0, widthPct: widthBar > 0 ? (ww / widthBar) * 100 : 0 };
      });
      bars.push({
        conversationId: node.conversationId,
        turnIndex: t.index,
        leftPx,
        widthPx: widthBar,
        leftPct: (leftPx / w) * 100,
        widthPct: (widthBar / w) * 100,
        status: t.status,
        waits,
      });
    }
  }
  return { axis, bars };
}

export function pickTickInterval(spanMs: number, widthPx: number): number {
  if (spanMs <= 0 || widthPx <= 0) return TICK_LADDER_MS[TICK_LADDER_MS.length - 1];
  for (const step of TICK_LADDER_MS) {
    if ((step / spanMs) * widthPx >= TL_TICK_MIN_PX) return step;
  }
  return TICK_LADDER_MS[TICK_LADDER_MS.length - 1];
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function sameDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

function monthDay(d: Date): string {
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

export function formatTickLabel(ts: number, spanMs: number, opts?: { firstOfDay?: boolean; now?: number }): string {
  const d = new Date(ts);
  const now = opts?.now ?? Date.now();
  const today = new Date(now);
  if (spanMs < 10 * 60 * 1000) {
    return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  }
  if (spanMs < 24 * 60 * 60 * 1000) {
    const time = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
    if (!sameDay(d, today)) return `${monthDay(d)} ${time}`;
    return time;
  }
  const intervalGteDay = spanMs >= 86_400_000 && (opts?.firstOfDay || spanMs >= 86_400_000);
  if (opts?.firstOfDay) {
    if (spanMs >= 86_400_000) return monthDay(d);
    return `${monthDay(d)} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }
  if (intervalGteDay && d.getHours() === 0 && d.getMinutes() === 0) return monthDay(d);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export interface AxisTick {
  ts: number;
  leftPct: number;
  label: string;
  major: boolean;
}

export function axisTicks(
  start: number,
  end: number,
  widthPx: number,
  now?: number,
  tsToPx?: (ts: number) => number,
  axis?: TimeAxis,
): AxisTick[] {
  const span = end - start;
  if (span <= 0 || widthPx <= 0) return [];
  // Compressed axis: size ticks for the active-span scale and drop ticks inside
  // collapsed gaps, otherwise every tick of an overnight gap piles into its 36px band.
  const gaps = axis?.compressed
    ? axis.segments.filter((s) => s.kind === 'gap' && s.widthPx === TL_GAP_W)
    : [];
  const activeSeg = axis?.compressed ? axis.segments.find((s) => s.kind === 'active' && s.endTs > s.startTs) : undefined;
  const pxPerMs = activeSeg ? activeSeg.widthPx / (activeSeg.endTs - activeSeg.startTs) : widthPx / span;
  const effSpan = pxPerMs > 0 ? widthPx / pxPerMs : span;
  const interval = pickTickInterval(effSpan, widthPx);
  const first = Math.ceil(start / interval) * interval;
  const ticks: AxisTick[] = [];
  const toPx = tsToPx ?? ((ts: number) => linearTsToPx(ts, start, end, widthPx));
  const inGap = (ts: number) => gaps.some((g) => ts > g.startTs && ts < g.endTs);
  let prevDay = -1;
  const majorPx = interval * pxPerMs;
  const showMinor = majorPx >= 140;
  for (let ts = first; ts <= end + 1; ts += interval) {
    if (ts < start) continue;
    if (inGap(ts)) {
      // ponytail: skip straight past the gap instead of iterating through it
      const g = gaps.find((x) => ts > x.startTs && ts < x.endTs)!;
      ts = Math.ceil(g.endTs / interval) * interval - interval;
      continue;
    }
    const d = new Date(ts);
    const day = d.getFullYear() * 1000 + d.getMonth() * 50 + d.getDate();
    const firstOfDay = day !== prevDay;
    prevDay = day;
    ticks.push({
      ts,
      leftPct: (toPx(ts) / widthPx) * 100,
      label: formatTickLabel(ts, span, { firstOfDay, now }),
      major: true,
    });
    if (showMinor) {
      const mid = ts + interval / 2;
      if (mid < end && !inGap(mid)) {
        ticks.push({
          ts: mid,
          leftPct: (toPx(mid) / widthPx) * 100,
          label: '',
          major: false,
        });
      }
    }
  }
  return ticks;
}

export interface ConnectorAnchor {
  parentId: string;
  childId: string;
  ts: number;
  leftPct: number;
}

export function connectorAnchors(
  nodes: readonly SubtreeTimelineNode[],
  axis: TimeAxis,
  visibleIds?: ReadonlySet<string>,
): ConnectorAnchor[] {
  const byId = new Map(nodes.map((n) => [n.conversationId, n]));
  const out: ConnectorAnchor[] = [];
  const w = Math.max(axis.trackWidthPx, 1);
  for (const child of nodes) {
    if (!child.parentConversationId) continue;
    if (visibleIds && (!visibleIds.has(child.conversationId) || !visibleIds.has(child.parentConversationId))) continue;
    const parent = byId.get(child.parentConversationId);
    if (!parent) continue;
    const firstTurn = child.timelineTurns[0]?.startTs ?? null;
    const ts = child.spawnedAt ?? firstTurn;
    if (ts == null) continue;
    const parentFirst = parent.timelineTurns[0]?.startTs;
    if (parentFirst != null && ts < parentFirst) continue;
    out.push({
      parentId: parent.conversationId,
      childId: child.conversationId,
      ts,
      leftPct: (axis.tsToPx(ts) / w) * 100,
    });
  }
  return out;
}

export function formatGapLabel(ms: number): string {
  return formatElapsedMs(ms).replace(/ 00m$/, '');
}

export function formatParallelism(ratio: number | null): string {
  if (ratio == null || !Number.isFinite(ratio) || ratio <= 0) return '';
  return `${ratio.toFixed(1)}× wall`;
}

export function zoomLabel(zoom: number): string {
  if (zoom >= 10) return `${Math.round(zoom)}×`;
  return `${Math.round(zoom * 100)}%`;
}

export function clampZoom(zoom: number, spanMs: number, trackWidthPx: number): number {
  const min = 1;
  // px per second at zoom z = z * trackWidthPx / (spanMs / 1000); cap it at 24.
  const maxBySpan = spanMs > 0 && trackWidthPx > 0 ? (24 * spanMs) / (1000 * trackWidthPx) : 64;
  const max = Math.min(64, Math.max(1, maxBySpan));
  if (!Number.isFinite(zoom)) return 1;
  return Math.min(max, Math.max(min, zoom));
}
