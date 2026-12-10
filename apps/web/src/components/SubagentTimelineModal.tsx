import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type MouseEvent, type WheelEvent } from 'react';
import { createPortal } from 'react-dom';
import { formatElapsedMs, type SubtreeTimeline, type SubtreeTimelineNode, type TimelineTurn } from '@tierwyn/shared';
import { getSubtreeTimeline } from '../api.js';
import {
  agentDotToken,
  axisTicks,
  clampZoom,
  descendantCounts,
  directChildCount,
  effectiveTurn,
  formatGapLabel,
  formatParallelism,
  layoutBars,
  timelineKpis,
  treeOrder,
  visibleNodes,
  zoomLabel,
  type BarLayout,
} from '../subagentTimeline.js';
import { Modal } from './Modal.js';

interface Props {
  rootConversationId: string;
  runningIds: ReadonlySet<string>;
  onOpenConversation: (id: string) => void;
  onClose: () => void;
  overlayClassName?: string;
}

interface Crumb {
  id: string;
  title: string;
}

interface TipState {
  x: number;
  y: number;
  node: SubtreeTimelineNode;
  turn: TimelineTurn;
}

const STATUS_LABEL: Record<string, string> = {
  done: 'Done',
  error: 'Error',
  interrupted: 'Interrupted',
  running: 'Running',
};

function barClass(status: string, depth: number): string {
  if (status === 'running') return 'tl-bar tl-bar--running';
  if (status === 'error') return 'tl-bar tl-bar--error';
  if (status === 'interrupted') return 'tl-bar tl-bar--interrupted';
  return depth === 0 ? 'tl-bar tl-bar--root' : 'tl-bar tl-bar--sub';
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function formatClock(ts: number): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function formatDateTime(ts: number): string {
  const d = new Date(ts);
  return `${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}, ${formatClock(ts)}`;
}

function waitingMs(turn: TimelineTurn): number {
  let sum = 0;
  for (const [a, b] of turn.waits) sum += Math.max(0, b - a);
  return sum;
}

function barAria(node: SubtreeTimelineNode, turn: TimelineTurn, totalTurns: number): string {
  return `Turn ${turn.index} of ${totalTurns}, ${node.spawnRole || node.modelLabel || node.agentType || node.title}, status ${turn.status}, worked ${formatElapsedMs(turn.workedMs)}, from ${formatClock(turn.startTs)} to ${formatClock(turn.endTs)}`;
}

export function SubagentTimelineModal({
  rootConversationId,
  runningIds,
  onOpenConversation,
  onClose,
  overlayClassName,
}: Props) {
  const [rootStack, setRootStack] = useState<Crumb[]>([]);
  const [focusId, setFocusId] = useState(rootConversationId);
  const [timeline, setTimeline] = useState<SubtreeTimeline | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [zoom, setZoom] = useState(1);
  const [wantCompressed, setWantCompressed] = useState(true);
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const [trackW, setTrackW] = useState(640);
  const [tip, setTip] = useState<TipState | null>(null);
  const [isCompactViewport, setIsCompactViewport] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(max-width: 640px), (max-height: 540px)').matches
      : false,
  );
  const [kpiCollapsed, setKpiCollapsed] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(max-width: 640px), (max-height: 540px)').matches
      : false,
  );
  const viewportRef = useRef<HTMLDivElement>(null);
  const tipTimer = useRef<number | null>(null);
  const fetchGen = useRef(0);

  useEffect(() => {
    setFocusId(rootConversationId);
    setRootStack([]);
    setCollapsed(new Set());
    setZoom(1);
  }, [rootConversationId]);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(max-width: 640px), (max-height: 540px)');
    const onChange = (e: MediaQueryListEvent) => {
      setIsCompactViewport(e.matches);
      setKpiCollapsed(e.matches);
    };
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  const load = useCallback((id: string) => {
    const gen = ++fetchGen.current;
    setLoading(true);
    setError(null);
    const ac = new AbortController();
    getSubtreeTimeline(id, ac.signal)
      .then((data) => {
        if (fetchGen.current !== gen) return;
        setTimeline(data);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (fetchGen.current !== gen) return;
        if (err && typeof err === 'object' && 'name' in err && (err as { name: string }).name === 'AbortError') return;
        setError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      });
    return () => ac.abort();
  }, []);

  useEffect(() => {
    setTimeline(null); // re-root: show skeleton/error for the new subtree, not the old one
    return load(focusId);
  }, [focusId, load]);

  const treeIdSet = useMemo(
    () => new Set(timeline?.nodes.map((n) => n.conversationId) ?? []),
    [timeline],
  );
  const runningInTree = useMemo(() => {
    const ids: string[] = [];
    for (const id of runningIds) {
      if (treeIdSet.has(id)) ids.push(id);
    }
    ids.sort();
    return ids.join(',');
  }, [runningIds, treeIdSet]);
  const anyTreeRunning = runningInTree.length > 0;

  useEffect(() => {
    if (!anyTreeRunning) return;
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [anyTreeRunning]);

  const prevRunningRef = useRef<string | null>(null);
  useEffect(() => {
    prevRunningRef.current = null;
  }, [focusId]);
  useEffect(() => {
    if (prevRunningRef.current === null) {
      prevRunningRef.current = runningInTree;
      return;
    }
    if (prevRunningRef.current === runningInTree) return;
    prevRunningRef.current = runningInTree;
    const handle = window.setTimeout(() => load(focusId), 2000);
    return () => window.clearTimeout(handle);
  }, [runningInTree, focusId, load]);

  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const measure = () => {
      const styles = getComputedStyle(el);
      const tree = parseFloat(styles.getPropertyValue('--tl-tree-w')) || 280;
      const meta = parseFloat(styles.getPropertyValue('--tl-meta-w')) || 112;
      setTrackW(Math.max(160, el.clientWidth - tree - meta));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [timeline, loading]);

  const ordered = useMemo(() => (timeline ? treeOrder(timeline.nodes) : []), [timeline]);
  const childCounts = useMemo(() => directChildCount(ordered), [ordered]);
  const descCounts = useMemo(() => descendantCounts(ordered), [ordered]);
  const vis = useMemo(() => visibleNodes(ordered, collapsed), [ordered, collapsed]);
  const visIds = useMemo(() => new Set(vis.map((n) => n.conversationId)), [vis]);

  const kpis = useMemo(
    () => (timeline ? timelineKpis(timeline, now, runningIds) : null),
    [timeline, now, runningIds],
  );

  const viewStart = kpis?.wallStartTs ?? timeline?.startTs ?? 0;
  const viewEnd = kpis?.wallEndTs ?? timeline?.endTs ?? 0;
  const span = Math.max(0, viewEnd - viewStart);
  const z = clampZoom(zoom, span, trackW);
  const widthPx = trackW * z;

  const { axis, bars } = useMemo(() => {
    if (!timeline) {
      return { axis: null as ReturnType<typeof layoutBars>['axis'] | null, bars: [] as BarLayout[] };
    }
    return layoutBars(timeline, viewStart, viewEnd || viewStart + 1, widthPx, now, runningIds, {
      compressed: wantCompressed,
      visibleIds: visIds,
    });
  }, [timeline, viewStart, viewEnd, widthPx, now, runningIds, wantCompressed, visIds]);

  const barsByNode = useMemo(() => {
    const m = new Map<string, BarLayout[]>();
    for (const b of bars) {
      const list = m.get(b.conversationId) ?? [];
      list.push(b);
      m.set(b.conversationId, list);
    }
    return m;
  }, [bars]);

  const ticks = useMemo(() => {
    if (!axis || span <= 0) return [];
    return axisTicks(viewStart, viewEnd || viewStart + 1, widthPx, now, axis.tsToPx, axis);
  }, [axis, viewStart, viewEnd, widthPx, now, span]);

  const canCompress = axis?.compressed === true || (wantCompressed && (axis?.segments.some((s) => s.kind === 'gap') ?? false));
  const usingCompressed = axis?.compressed === true;

  const openNode = useCallback((id: string) => {
    onClose();
    onOpenConversation(id);
  }, [onClose, onOpenConversation]);

  const focusSubtree = useCallback((n: SubtreeTimelineNode) => {
    setRootStack((prev) => [...prev, { id: focusId, title: timeline?.nodes[0]?.title ?? focusId }]);
    setFocusId(n.conversationId);
    setCollapsed(new Set());
    setZoom(1);
  }, [focusId, timeline]);

  const crumbTo = useCallback((index: number) => {
    setRootStack((prev) => {
      const next = prev.slice(0, index);
      const target = prev[index];
      if (target) setFocusId(target.id);
      return next;
    });
    setCollapsed(new Set());
    setZoom(1);
  }, []);

  const toggleCollapse = useCallback((id: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const collapseAll = useCallback(() => {
    const next = new Set<string>();
    for (const n of ordered) {
      if (n.depth >= 1 && (childCounts.get(n.conversationId) ?? 0) > 0) next.add(n.conversationId);
    }
    setCollapsed(next);
  }, [ordered, childCounts]);

  const showTip = useCallback((e: MouseEvent, node: SubtreeTimelineNode, turn: TimelineTurn) => {
    const x = e.clientX;
    const y = e.clientY;
    if (tipTimer.current) window.clearTimeout(tipTimer.current);
    const delay = tip ? 0 : 120;
    tipTimer.current = window.setTimeout(() => {
      const pad = 12;
      const tw = 280;
      const th = 160;
      setTip({
        x: Math.min(window.innerWidth - tw - pad, Math.max(pad, x + 14)),
        y: y + 16 + th > window.innerHeight ? y - th - 8 : y + 16,
        node,
        turn,
      });
    }, delay);
  }, [tip]);

  const hideTip = useCallback(() => {
    if (tipTimer.current) window.clearTimeout(tipTimer.current);
    tipTimer.current = null;
    setTip(null);
  }, []);

  useEffect(() => () => {
    if (tipTimer.current) window.clearTimeout(tipTimer.current);
  }, []);

  const onViewportWheel = useCallback((e: WheelEvent<HTMLDivElement>) => {
    if (!e.ctrlKey && !e.metaKey) return;
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.4 : 1 / 1.4;
    setZoom((prev) => clampZoom(prev * factor, span, trackW));
  }, [span, trackW]);

  const onViewportKey = useCallback((e: KeyboardEvent<HTMLDivElement>) => {
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
    if (e.key === '+' || e.key === '=') {
      e.preventDefault();
      setZoom((z0) => clampZoom(z0 * 1.4, span, trackW));
    } else if (e.key === '-' || e.key === '_') {
      e.preventDefault();
      setZoom((z0) => clampZoom(z0 / 1.4, span, trackW));
    } else if (e.key === '0') {
      e.preventDefault();
      setZoom(1);
    }
  }, [span, trackW]);

  const rootTitle = timeline?.nodes[0]?.title ?? 'Conversation';
  const totalTurns = vis.reduce((s, n) => s + n.timelineTurns.length, 0);
  const canvasStyle = {
    '--tl-track-w': `${widthPx}px`,
    width: `calc(var(--tl-tree-w) + ${widthPx}px + var(--tl-meta-w))`,
  } as CSSProperties;

  const nowLeftPct = axis && kpis?.anyRunning && viewEnd > viewStart
    ? (axis.tsToPx(now) / Math.max(widthPx, 1)) * 100
    : null;

  const subHeader = (
    <div className="tl-subheader">
      {rootStack.length > 0 && (
        <div className="tl-crumbs">
          {rootStack.map((c, i) => (
            <span key={`${c.id}-${i}`} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
              <button type="button" className="tl-crumb" onClick={() => crumbTo(i)}>{c.title}</button>
              <span className="tl-crumb-sep">/</span>
            </span>
          ))}
          <span className="tl-crumb" style={{ color: 'var(--text-1)', cursor: 'default' }}>{rootTitle}</span>
        </div>
      )}
      {isCompactViewport && (
        <button
          type="button"
          className="tl-kpi-toggle"
          aria-expanded={!kpiCollapsed}
          onClick={() => setKpiCollapsed((prev) => !prev)}
        >
          <span className="tl-kpi-toggle-summary">
            {kpis
              ? `Stats: ${formatElapsedMs(kpis.wallClockMs)} wall · ${kpis.descendantCountLabel} agent${kpis.descendantCount === 1 ? '' : 's'} · ${kpis.subagentTurns} turn${kpis.subagentTurns === 1 ? '' : 's'}`
              : 'Stats: …'}
          </span>
          <span className="tl-kpi-toggle-chevron" aria-hidden="true">
            {kpiCollapsed ? '▸' : '▾'}
          </span>
        </button>
      )}
      {(!isCompactViewport || !kpiCollapsed) && (
        <div className="tl-kpi-grid">
          {(loading && !timeline ? [
            ['Wall clock', '…', ''],
            ['Subagent tree', '…', ''],
            ['Total effort', '…', ''],
            ['Subagents', '…', ''],
            ['Subagent turns', '…', ''],
            ['Max depth', '…', ''],
          ] : kpis ? [
            ['Wall clock', formatElapsedMs(kpis.wallClockMs), kpis.anyRunning ? 'Running' : (kpis.wallStartTs != null && kpis.wallEndTs != null ? `${formatClock(kpis.wallStartTs)} → ${formatClock(kpis.wallEndTs)}` : '')],
            ['Subagent tree', kpis.descendantsPrefix + formatElapsedMs(kpis.descendantsMs), `${kpis.descendantCount} descendant${kpis.descendantCount === 1 ? '' : 's'}`],
            ['Total effort', kpis.totalPrefix + formatElapsedMs(kpis.totalMs), formatParallelism(kpis.parallelism)],
            ['Subagents', kpis.descendantCountLabel, kpis.descendantRunning ? '1+ running' : 'in this tree'],
            ['Subagent turns', String(kpis.subagentTurns), 'across descendants'],
            ['Max depth', String(kpis.maxDepth), kpis.maxDepth === 0 ? 'root only' : `root → L${kpis.maxDepth}`],
          ] : []).map(([label, value, hint]) => (
            <div key={label} className="turn-overview-card">
              <span className="turn-stat-label">{label}</span>
              <span className="turn-stat-value">{value}</span>
              {hint ? <span className="turn-stat-hint">{hint}</span> : null}
            </div>
          ))}
        </div>
      )}
      <div className="tl-toolbar">
        <div className="tl-toolbar-group">
          <div className="tl-seg" role="group" aria-label="Time scale">
            <button
              type="button"
              className={wantCompressed ? 'is-active' : undefined}
              disabled={!canCompress && !wantCompressed}
              onClick={() => setWantCompressed(true)}
            >
              Compressed
            </button>
            <button
              type="button"
              className={!wantCompressed ? 'is-active' : undefined}
              onClick={() => setWantCompressed(false)}
            >
              Linear
            </button>
          </div>
          <button type="button" className="tl-ghost" onClick={collapseAll}>Collapse all</button>
          <button type="button" className="tl-ghost" onClick={() => setCollapsed(new Set())}>Expand all</button>
        </div>
        <div className="tl-legend" aria-hidden="true">
          <span><span className="tl-legend-swatch tl-legend-swatch--root" />Root</span>
          <span><span className="tl-legend-swatch tl-legend-swatch--sub" />Subagent</span>
          <span><span className="tl-legend-swatch tl-legend-swatch--run" />Running</span>
          <span><span className="tl-legend-swatch tl-legend-swatch--err" />Error</span>
          <span><span className="tl-legend-swatch tl-legend-swatch--int" />Interrupted</span>
          <span><span className="tl-legend-swatch tl-legend-swatch--wait" />Waiting</span>
        </div>
        <div className="tl-toolbar-group">
          <button type="button" className="tl-ghost" onClick={() => setZoom((z0) => clampZoom(z0 / 1.4, span, trackW))} aria-label="Zoom out">−</button>
          <button type="button" className="tl-ghost" onClick={() => setZoom(1)}>Fit</button>
          <button type="button" className="tl-ghost" onClick={() => setZoom((z0) => clampZoom(z0 * 1.4, span, trackW))} aria-label="Zoom in">+</button>
          <span className="tl-zoom-readout">{zoomLabel(z)}</span>
        </div>
      </div>
      {timeline?.truncated && (
        <div className="tl-truncation-banner">
          ⚠ Showing first 500 conversations{timeline.omittedCount ? ` (${timeline.omittedCount} omitted)` : ''}. Open a child conversation to view deeper subtrees.
        </div>
      )}
    </div>
  );

  const footer = (
    <div className="tl-footer">
      <span>
        {anyTreeRunning && <span className="tl-live-dot" aria-hidden="true" />}
        {timeline ? `Computed ${new Date(timeline.computedAt).toLocaleTimeString()}` : 'Loading…'}
        {anyTreeRunning ? ' · Live updating' : ''}
      </span>
      <span className="tl-footer-hint">Click row to open · Click bar to open conversation · Ctrl+scroll to zoom</span>
    </div>
  );

  return (
    <Modal
      title={
        <span className="turn-modal-title">
          <svg className="turn-modal-title-icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M3 6h18" />
            <rect x="5" y="9" width="6" height="4" rx="1" />
            <rect x="13" y="9" width="5" height="4" rx="1" />
            <rect x="8" y="15" width="8" height="4" rx="1" />
          </svg>
          <span className="turn-modal-title-text">Subagent Timeline</span>
        </span>
      }
      onClose={onClose}
      className="subagent-timeline-modal"
      overlayClassName={['subagent-timeline-overlay', overlayClassName].filter(Boolean).join(' ')}
      ariaLabel="Subagent timeline"
      headerActions={
        <div className="turn-modal-header-badges">
          <span className="turn-modal-badge turn-modal-badge--agent" title={rootTitle}>
            <span className="turn-modal-badge-text">{rootTitle}</span>
          </span>
          {kpis?.anyRunning ? (
            <span className="turn-modal-badge turn-modal-badge--running">
              <span className="turn-status-pulse" />
              <span>Running {formatElapsedMs(kpis.wallClockMs)}</span>
            </span>
          ) : kpis ? (
            <span className="turn-modal-badge turn-modal-badge--settled">{formatElapsedMs(kpis.wallClockMs)}</span>
          ) : null}
        </div>
      }
      subHeader={subHeader}
      footer={footer}
    >
      {error && !timeline ? (
        <div className="tl-error-wrap">
          <div className="tl-error-card">
            <div>{error}</div>
            <button type="button" className="modal-btn primary" onClick={() => load(focusId)}>Retry</button>
          </div>
        </div>
      ) : loading && !timeline ? (
        <div className="tl-viewport" ref={viewportRef}>
          <div className="tl-canvas" style={canvasStyle}>
            {Array.from({ length: 6 }, (_, i) => (
              <div key={i} className="tl-row">
                <div className="tl-col-tree" />
                <div className="tl-col-track">
                  <div className="tl-skeleton-bar" style={{ left: `${8 + i * 6}%`, width: `${18 + (i % 3) * 10}%` }} />
                </div>
                <div className="tl-col-meta" />
              </div>
            ))}
          </div>
        </div>
      ) : totalTurns === 0 ? (
        <div className="tl-empty-wrap">
          <div className="turn-modal-empty-card">No turn activity recorded in this conversation tree yet.</div>
        </div>
      ) : (
        <div
          className="tl-viewport"
          ref={viewportRef}
          onWheel={onViewportWheel}
          onKeyDown={onViewportKey}
          tabIndex={0}
        >
          <div className="tl-canvas" style={canvasStyle} role="treegrid" aria-label="Subagent timeline">
            <div className="tl-axis-row">
              <div className="tl-col-tree">Agent tree</div>
              <div className="tl-col-track">
                {ticks.map((t) => (
                  <div
                    key={`${t.major ? 'M' : 'm'}-${t.ts}`}
                    className={t.major ? 'tl-grid-line' : 'tl-grid-line tl-grid-line--minor'}
                    style={{ left: `${t.leftPct}%` }}
                  />
                ))}
                {usingCompressed && axis?.segments.filter((s) => s.kind === 'gap').map((g) => (
                  <div
                    key={`gap-${g.startTs}`}
                    className="tl-gap-band"
                    style={{ left: g.startPx, width: g.widthPx }}
                    title={`${formatClock(g.startTs)} → ${formatClock(g.endTs)}`}
                  >
                    <span className="tl-gap-label">{formatGapLabel(g.endTs - g.startTs)}</span>
                  </div>
                ))}
                {nowLeftPct != null && nowLeftPct >= 0 && nowLeftPct <= 100 && (
                  <>
                    <div className="tl-now-line" style={{ left: `${nowLeftPct}%` }} />
                    <span className="tl-now-pill" style={{ left: `${nowLeftPct}%` }}>NOW</span>
                  </>
                )}
                {ticks.filter((t) => t.major).map((t) => (
                  <span
                    key={`lbl-${t.ts}`}
                    style={{ position: 'absolute', left: `${t.leftPct}%`, top: 8, transform: 'translateX(4px)', whiteSpace: 'nowrap' }}
                  >
                    {t.label}
                  </span>
                ))}
              </div>
              <div className="tl-col-meta">Turns · wrk</div>
            </div>
            {vis.map((n) => {
              const kids = childCounts.get(n.conversationId) ?? 0;
              const hiddenN = descCounts.get(n.conversationId) ?? 0;
              const isCollapsed = collapsed.has(n.conversationId);
              const running = runningIds.has(n.conversationId);
              const token = agentDotToken(n.agentType);
              const nodeBars = barsByNode.get(n.conversationId) ?? [];
              const label = n.spawnRole || n.modelLabel || n.agentType || n.title;
              const task = n.description || n.title;
              const worked = running ? `≥ ${formatElapsedMs(n.workedMs)}` : formatElapsedMs(n.workedMs);
              return (
                <div
                  key={n.conversationId}
                  className={n.depth === 0 ? 'tl-row tl-row--root' : 'tl-row'}
                  role="row"
                  aria-level={n.depth + 1}
                  aria-expanded={kids > 0 ? !isCollapsed : undefined}
                  style={{ '--depth': n.depth, '--tl-bar-color': `var(--tl-agent-${token})` } as CSSProperties}
                >
                  <div className="tl-col-tree" role="gridcell">
                    {kids > 0 ? (
                      <button
                        type="button"
                        className="tl-chevron-btn"
                        aria-label={isCollapsed ? 'Expand' : 'Collapse'}
                        onClick={(e) => { e.stopPropagation(); toggleCollapse(n.conversationId); }}
                      >
                        {isCollapsed ? '▸' : '▾'}
                      </button>
                    ) : (
                      <span className="tl-chevron-btn" aria-hidden="true" />
                    )}
                    {n.depth > 0 && <span className="tl-branch-glyph" aria-hidden="true">↳</span>}
                    <span
                      className={`tl-agent-dot tl-agent-dot--${token}${running ? ' tl-agent-dot--running' : ''}`}
                      aria-hidden="true"
                    />
                    <button
                      type="button"
                      className="tl-node-btn"
                      onClick={() => openNode(n.conversationId)}
                      title={task}
                    >
                      <span className="tl-node-line1">
                        <span className="tl-node-name">{label}</span>
                        {n.designation && <span className="conversation-designation">{n.designation}</span>}
                        {n.depth > 6 && <span className="tl-depth-pill">D{n.depth}</span>}
                        {isCollapsed && hiddenN > 0 && <span className="tl-collapsed-pill">+{hiddenN}</span>}
                      </span>
                      <span className="tl-node-task">{task}</span>
                    </button>
                    {hiddenN > 0 && n.conversationId !== focusId && (
                      <button
                        type="button"
                        className="tl-focus-btn"
                        title="Focus subtree"
                        aria-label="Focus subtree"
                        onClick={(e) => { e.stopPropagation(); focusSubtree(n); }}
                      >
                        ⌖
                      </button>
                    )}
                  </div>
                  <div className="tl-col-track" role="gridcell">
                    {ticks.map((t) => (
                      <div
                        key={`g-${n.conversationId}-${t.ts}`}
                        className={t.major ? 'tl-grid-line' : 'tl-grid-line tl-grid-line--minor'}
                        style={{ left: `${t.leftPct}%` }}
                      />
                    ))}
                    {usingCompressed && axis?.segments.filter((s) => s.kind === 'gap').map((g) => (
                      <div key={`rgap-${n.conversationId}-${g.startTs}`} className="tl-gap-band" style={{ left: g.startPx, width: g.widthPx }} />
                    ))}
                    {nowLeftPct != null && (
                      <div className="tl-now-line" style={{ left: `${nowLeftPct}%` }} />
                    )}
                    {nodeBars.map((b) => {
                      const raw = n.timelineTurns.find((t) => t.index === b.turnIndex);
                      if (!raw) return null;
                      const t = effectiveTurn(n, raw, now, runningIds);
                      const glyph = b.status === 'error' && b.widthPx >= 18
                        ? '✕'
                        : b.status === 'interrupted' && b.widthPx >= 18
                          ? '‖'
                          : null;
                      return (
                        <button
                          key={`${n.conversationId}-${b.turnIndex}`}
                          type="button"
                          className={barClass(b.status, n.depth)}
                          style={{ left: `${b.leftPct}%`, width: `${b.widthPct}%` }}
                          aria-label={barAria(n, t, n.timelineTurns.length)}
                          onMouseEnter={(e) => showTip(e, n, t)}
                          onMouseMove={(e) => showTip(e, n, t)}
                          onMouseLeave={hideTip}
                          onClick={() => openNode(n.conversationId)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault();
                              openNode(n.conversationId);
                            }
                          }}
                        >
                          {t.waits.map((w, i) => (
                            <span
                              key={i}
                              className="tl-bar-wait"
                              style={{ left: `${b.waits[i]?.leftPct ?? 0}%`, width: `${b.waits[i]?.widthPct ?? 0}%` }}
                            />
                          ))}
                          {glyph}
                        </button>
                      );
                    })}
                  </div>
                  <div className="tl-col-meta" role="gridcell">
                    <span className="tl-meta-turns">{n.turns}t</span>
                    <span className="tl-meta-sep" aria-hidden="true">&nbsp;·&nbsp;</span>
                    <span className="tl-meta-worked">{worked}</span>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
      {tip && createPortal(
        <div className="tl-tooltip" style={{ left: tip.x, top: tip.y }}>
          <div className="tl-tooltip-head">
            <span>● {tip.node.spawnRole || tip.node.modelLabel || tip.node.agentType || tip.node.title}{tip.node.designation ? `  [${tip.node.designation}]` : ''}</span>
            <span className="tl-tooltip-status">{STATUS_LABEL[tip.turn.status] ?? tip.turn.status}</span>
          </div>
          <div className="tl-tooltip-sub">Turn #{tip.turn.index} · {tip.node.agentType || 'agent'}{tip.turn.modelLabel ? ` / ${tip.turn.modelLabel}` : ''}</div>
          <div className="tl-tooltip-hr" />
          <div className="tl-tooltip-row"><span className="tl-tooltip-k">Start</span><span>{formatDateTime(tip.turn.startTs)}</span></div>
          <div className="tl-tooltip-row"><span className="tl-tooltip-k">End</span><span>{formatDateTime(tip.turn.endTs)}</span></div>
          <div className="tl-tooltip-row"><span className="tl-tooltip-k">Worked</span><span>{formatElapsedMs(tip.turn.workedMs)}{tip.turn.status === 'running' ? ' (running)' : ''}</span></div>
          {waitingMs(tip.turn) > 0 && (
            <div className="tl-tooltip-row">
              <span className="tl-tooltip-k">Waiting</span>
              <span>{formatElapsedMs(waitingMs(tip.turn))}  (wall {formatElapsedMs(tip.turn.endTs - tip.turn.startTs)})</span>
            </div>
          )}
          <div className="tl-tooltip-foot">Click to open conversation</div>
        </div>,
        document.body,
      )}
    </Modal>
  );
}
