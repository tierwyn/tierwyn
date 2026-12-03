import { describe, it, expect } from 'vitest';
import type { SubtreeTimeline, SubtreeTimelineNode, TimelineTurn } from '@tierwyn/shared';
import {
  agentDotToken,
  axisTicks,
  buildTimeAxis,
  clampZoom,
  connectorAnchors,
  descendantCounts,
  effectiveTurn,
  layoutBars,
  pickTickInterval,
  TL_GAP_W,
  TL_MIN_BAR_PX,
  timelineKpis,
  treeOrder,
  visibleNodes,
  formatTickLabel,
} from './subagentTimeline.js';

function turn(partial: Partial<TimelineTurn> & Pick<TimelineTurn, 'index' | 'startTs' | 'endTs'>): TimelineTurn {
  return {
    workedMs: partial.workedMs ?? Math.max(0, partial.endTs - partial.startTs),
    status: partial.status ?? 'done',
    modelLabel: partial.modelLabel ?? null,
    waits: partial.waits ?? [],
    ...partial,
  };
}

function node(partial: Partial<SubtreeTimelineNode> & Pick<SubtreeTimelineNode, 'conversationId' | 'depth'>): SubtreeTimelineNode {
  return {
    parentConversationId: partial.parentConversationId ?? (partial.depth === 0 ? null : 'root'),
    title: partial.title ?? partial.conversationId,
    workedMs: partial.workedMs ?? 0,
    turns: partial.turns ?? (partial.timelineTurns?.length ?? 0),
    lastEventTs: partial.lastEventTs ?? null,
    description: partial.description ?? null,
    designation: partial.designation ?? null,
    spawnRole: partial.spawnRole ?? null,
    spawnedAt: partial.spawnedAt ?? null,
    agentType: partial.agentType ?? null,
    modelLabel: partial.modelLabel ?? null,
    timelineTurns: partial.timelineTurns ?? [],
    ...partial,
  };
}

function timeline(nodes: SubtreeTimelineNode[], extra?: Partial<SubtreeTimeline>): SubtreeTimeline {
  const turns = nodes.flatMap((n) => n.timelineTurns);
  const startTs = turns.length ? Math.min(...turns.map((t) => t.startTs)) : null;
  const endTs = turns.length ? Math.max(...turns.map((t) => t.endTs)) : null;
  const selfMs = nodes[0]?.workedMs ?? 0;
  const descendantsMs = nodes.slice(1).reduce((s, n) => s + n.workedMs, 0);
  return {
    rootConversationId: nodes[0]?.conversationId ?? 'root',
    selfMs,
    descendantsMs,
    totalMs: selfMs + descendantsMs,
    descendantCount: Math.max(0, nodes.length - 1),
    truncated: false,
    omittedCount: 0,
    nodes,
    computedAt: 0,
    startTs,
    endTs,
    ...extra,
  };
}

describe('pickTickInterval', () => {
  it('picks 10s for a 1 minute span at 960px', () => {
    expect(pickTickInterval(60_000, 960)).toBe(10_000);
  });

  it('picks 10 minutes for a 1 hour span at 960px', () => {
    expect(pickTickInterval(3_600_000, 960)).toBe(600_000);
  });

  it('picks 12 hours for a 3 day span at 960px', () => {
    expect(pickTickInterval(3 * 86_400_000, 960)).toBe(43_200_000);
  });
});

describe('formatTickLabel', () => {
  it('uses HH:MM:SS when the visible span is under 10 minutes', () => {
    expect(formatTickLabel(Date.UTC(2026, 11, 3, 14, 2, 15), 5 * 60 * 1000)).toMatch(/^\d{2}:\d{2}:\d{2}$/);
  });

  it('uses HH:MM when the visible span is hours on the same day', () => {
    const now = new Date();
    const ts = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 14, 5, 0).getTime();
    expect(formatTickLabel(ts, 2 * 60 * 60 * 1000, { now: now.getTime() })).toMatch(/^\d{2}:\d{2}$/);
  });
});

describe('axisTicks', () => {
  it('emits major ticks across a 1 hour window', () => {
    const ticks = axisTicks(0, 3_600_000, 960);
    const majors = ticks.filter((t) => t.major);
    expect(majors.length).toBeGreaterThan(3);
    expect(majors[0].leftPct).toBeGreaterThanOrEqual(0);
    expect(majors[majors.length - 1].leftPct).toBeLessThanOrEqual(100);
  });
});

describe('buildTimeAxis compression', () => {
  it('maps a qualifying idle gap to exactly TL_GAP_W and stays monotonic', () => {
    const active: Array<[number, number]> = [
      [0, 60_000],
      [60_000 + 2 * 3_600_000, 60_000 + 2 * 3_600_000 + 60_000],
    ];
    const viewStart = 0;
    const viewEnd = active[1][1];
    const axis = buildTimeAxis(active, viewStart, viewEnd, 800, true);
    expect(axis.compressed).toBe(true);
    const gaps = axis.segments.filter((s) => s.kind === 'gap');
    expect(gaps.length).toBe(1);
    expect(gaps[0].widthPx).toBe(TL_GAP_W);

    const samples = [viewStart, 30_000, 60_000, 60_000 + 3_600_000, viewEnd];
    let prev = -1;
    for (const ts of samples) {
      const px = axis.tsToPx(ts);
      expect(px).toBeGreaterThanOrEqual(prev);
      prev = px;
    }
    expect(axis.tsToPx(viewEnd)).toBeCloseTo(800, 5);
  });

  it('stays linear when no gap exceeds the threshold', () => {
    const axis = buildTimeAxis([[0, 10_000], [12_000, 20_000]], 0, 20_000, 400, true);
    expect(axis.compressed).toBe(false);
    expect(axis.tsToPx(10_000)).toBeCloseTo(200, 5);
  });
});

describe('layoutBars', () => {
  it('enforces a 6px minimum bar width', () => {
    const t = timeline([
      node({
        conversationId: 'root',
        depth: 0,
        parentConversationId: null,
        timelineTurns: [turn({ index: 1, startTs: 0, endTs: 2, workedMs: 2 })],
        turns: 1,
        workedMs: 2,
      }),
    ]);
    const { bars } = layoutBars(t, 0, 3_600_000, 600, 3_600_000, new Set());
    expect(bars[0].widthPx).toBe(TL_MIN_BAR_PX);
    expect(bars[0].widthPct).toBeGreaterThan(0);
  });
});

describe('timelineKpis', () => {
  it('derives wall clock, prefixes, subagent turns, and max depth', () => {
    const t = timeline([
      node({
        conversationId: 'root',
        depth: 0,
        parentConversationId: null,
        workedMs: 10_000,
        turns: 2,
        timelineTurns: [
          turn({ index: 1, startTs: 1_000, endTs: 5_000, workedMs: 4_000 }),
          turn({ index: 2, startTs: 8_000, endTs: 11_000, workedMs: 3_000, status: 'interrupted' }),
        ],
      }),
      node({
        conversationId: 'child',
        depth: 1,
        parentConversationId: 'root',
        workedMs: 4_000,
        turns: 1,
        timelineTurns: [turn({ index: 1, startTs: 2_000, endTs: 6_000, workedMs: 4_000 })],
      }),
      node({
        conversationId: 'grand',
        depth: 2,
        parentConversationId: 'child',
        workedMs: 1_000,
        turns: 3,
        timelineTurns: [turn({ index: 1, startTs: 3_000, endTs: 4_000, workedMs: 1_000 })],
      }),
    ]);
    const kpis = timelineKpis(t, 20_000, new Set(['root']));
    expect(kpis.wallStartTs).toBe(1_000);
    expect(kpis.wallEndTs).toBe(20_000);
    expect(kpis.wallClockMs).toBe(19_000);
    expect(kpis.subagentTurns).toBe(4);
    expect(kpis.maxDepth).toBe(2);
    expect(kpis.descendantCount).toBe(2);
    expect(kpis.anyRunning).toBe(true);
    expect(kpis.descendantRunning).toBe(false);
    expect(kpis.totalPrefix).toBe('');
    expect(kpis.descendantsPrefix).toBe('');
  });

  it('prefixes effort with ≥ when a descendant is running', () => {
    const t = timeline([
      node({
        conversationId: 'root',
        depth: 0,
        parentConversationId: null,
        workedMs: 1,
        turns: 1,
        timelineTurns: [turn({ index: 1, startTs: 0, endTs: 10 })],
      }),
      node({
        conversationId: 'child',
        depth: 1,
        parentConversationId: 'root',
        workedMs: 1,
        turns: 1,
        timelineTurns: [turn({ index: 1, startTs: 0, endTs: 10, status: 'interrupted' })],
      }),
    ]);
    const kpis = timelineKpis(t, 50, new Set(['child']));
    expect(kpis.descendantsPrefix).toBe('≥ ');
    expect(kpis.totalPrefix).toBe('≥ ');
    expect(kpis.descendantCountLabel).toBe('1');
  });

  it('shows 500+ when the tree is truncated', () => {
    const t = timeline([
      node({ conversationId: 'root', depth: 0, parentConversationId: null }),
    ], { truncated: true, descendantCount: 499, omittedCount: 12 });
    expect(timelineKpis(t, 0, new Set()).descendantCountLabel).toBe('500+');
  });
});

describe('effectiveTurn', () => {
  it('promotes the live last turn to running and extends endTs to now', () => {
    const n = node({
      conversationId: 'c1',
      depth: 0,
      parentConversationId: null,
      timelineTurns: [
        turn({ index: 1, startTs: 0, endTs: 10, status: 'done' }),
        turn({ index: 2, startTs: 20, endTs: 30, status: 'interrupted' }),
      ],
    });
    const ext = effectiveTurn(n, n.timelineTurns[1], 90, new Set(['c1']));
    expect(ext.status).toBe('running');
    expect(ext.endTs).toBe(90);
    expect(effectiveTurn(n, n.timelineTurns[0], 90, new Set(['c1'])).status).toBe('done');
  });
});

describe('treeOrder / visibleNodes', () => {
  it('walks parent then children, and collapse hides descendants', () => {
    const nodes = [
      node({ conversationId: 'root', depth: 0, parentConversationId: null }),
      node({ conversationId: 'b', depth: 1, parentConversationId: 'root' }),
      node({ conversationId: 'a', depth: 1, parentConversationId: 'root' }),
      node({ conversationId: 'a1', depth: 2, parentConversationId: 'a' }),
    ];
    const ordered = treeOrder(nodes);
    expect(ordered.map((n) => n.conversationId)).toEqual(['root', 'b', 'a', 'a1']);
    const vis = visibleNodes(ordered, new Set(['a']));
    expect(vis.map((n) => n.conversationId)).toEqual(['root', 'b', 'a']);
    expect(descendantCounts(nodes).get('root')).toBe(3);
    expect(descendantCounts(nodes).get('a')).toBe(1);
  });
});

describe('agentDotToken', () => {
  it('maps known adapter types and hashes unknowns into the palette', () => {
    expect(agentDotToken('claude-code')).toBe('claude');
    expect(agentDotToken('grok-bot')).toBe('grok');
    expect(agentDotToken('cursor')).toBe('cursor');
    const a = agentDotToken('kiro');
    const b = agentDotToken('kiro');
    expect(a).toBe(b);
    expect(['claude', 'cursor', 'codex', 'antigravity', 'grok', 'pi', 'hermes', 'copilot']).toContain(a);
  });
});

describe('connectorAnchors', () => {
  it('anchors on spawnedAt and skips anchors before the parent first turn', () => {
    const nodes = [
      node({
        conversationId: 'root',
        depth: 0,
        parentConversationId: null,
        timelineTurns: [turn({ index: 1, startTs: 100, endTs: 400 })],
      }),
      node({
        conversationId: 'child',
        depth: 1,
        parentConversationId: 'root',
        spawnedAt: 200,
        timelineTurns: [turn({ index: 1, startTs: 250, endTs: 300 })],
      }),
      node({
        conversationId: 'skew',
        depth: 1,
        parentConversationId: 'root',
        spawnedAt: 10,
        timelineTurns: [turn({ index: 1, startTs: 20, endTs: 30 })],
      }),
    ];
    const axis = buildTimeAxis([[100, 400]], 100, 400, 300, false);
    const anchors = connectorAnchors(nodes, axis);
    expect(anchors).toHaveLength(1);
    expect(anchors[0]).toMatchObject({ parentId: 'root', childId: 'child', ts: 200 });
  });
});

describe('clampZoom', () => {
  it('never goes below 1×', () => {
    expect(clampZoom(0.2, 60_000, 800)).toBe(1);
  });
});

describe('clampZoom max', () => {
  it('caps so one second never exceeds 24px', () => {
    // 1 h span on 1000px: 24px/s needs 24 * 3600 / 1000 = 86.4× → capped at 64
    expect(clampZoom(1000, 3_600_000, 1000)).toBe(64);
    // 60 s span on 1000px: 1× is already 16.7px/s, cap = 1.44×
    expect(clampZoom(10, 60_000, 1000)).toBeCloseTo(1.44, 5);
  });
});

describe('axisTicks on a compressed axis', () => {
  it('puts no tick inside a collapsed gap and keeps ticks in the active spans', () => {
    const H = 3_600_000;
    const intervals: Array<[number, number]> = [[0, 0.5 * H], [18.5 * H, 19 * H]];
    const axis = buildTimeAxis(intervals, 0, 19 * H, 1000, true);
    expect(axis.compressed).toBe(true);
    const ticks = axisTicks(0, 19 * H, 1000, 0, axis.tsToPx, axis);
    const gap = axis.segments.find((s) => s.kind === 'gap')!;
    expect(ticks.some((t) => t.ts > gap.startTs && t.ts < gap.endTs)).toBe(false);
    expect(ticks.filter((t) => t.major && t.ts < 0.5 * H).length).toBeGreaterThan(1);
    expect(ticks.filter((t) => t.major && t.ts > 18.5 * H).length).toBeGreaterThan(1);
  });
});
