import type { HelperEvent, HelperStatus } from '@tierwyn/shared';
import type { PartialEvent } from './mapping.js';

export interface OpenCodeAcpUsage {
  used?: number;
  size?: number;
  costUsd?: number;
}

const WRITE_KINDS = new Set(['edit', 'write', 'create', 'delete']);

function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (content && typeof content === 'object') {
    const c = content as Record<string, unknown>;
    if (c.type === 'text') return String(c.text ?? '');
  }
  return '';
}

function flattenContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts = content
      .map((item) => {
        if (!item || typeof item !== 'object') return '';
        const c = item as Record<string, unknown>;
        if (c.type === 'content' && c.content) return contentText(c.content);
        if (c.type === 'diff') {
          const path = String(c.path ?? '');
          const newText = String(c.newText ?? '');
          return newText || (path ? `(edited ${path})` : '');
        }
        return contentText(c);
      })
      .filter(Boolean);
    return parts.join('') || (content.length ? JSON.stringify(content) : '');
  }
  if (content == null) return '';
  return contentText(content) || JSON.stringify(content);
}

function fileKind(toolKind: string): 'created' | 'modified' | 'deleted' {
  if (toolKind === 'create') return 'created';
  if (toolKind === 'delete') return 'deleted';
  return 'modified';
}

function isEmptyText(v: unknown): boolean {
  return v == null || v === '';
}

function diffKind(oldText: unknown, newText: unknown): 'created' | 'modified' | 'deleted' {
  if (isEmptyText(oldText)) return 'created';
  if (isEmptyText(newText)) return 'deleted';
  return 'modified';
}

function diffFileChanges(content: unknown, toolUseId: string): PartialEvent[] {
  if (!Array.isArray(content)) return [];
  const out: PartialEvent[] = [];
  for (const item of content) {
    if (!item || typeof item !== 'object') continue;
    const c = item as Record<string, unknown>;
    if (c.type !== 'diff') continue;
    const path = typeof c.path === 'string' ? c.path : '';
    if (!path) continue;
    out.push({
      type: 'file_change',
      payload: {
        path,
        kind: diffKind(c.oldText, c.newText),
        toolUseId,
      },
    });
  }
  return out;
}

function extractCostUsd(rawCost: unknown): number | undefined {
  if (typeof rawCost === 'number' && Number.isFinite(rawCost)) return rawCost;
  if (rawCost && typeof rawCost === 'object') {
    const amount = (rawCost as Record<string, unknown>).amount;
    if (typeof amount === 'number' && Number.isFinite(amount)) return amount;
  }
  return undefined;
}

/** Map an OpenCode/KiloCode ACP `session/update` params object into NormalisedEvent partials
 *  and optional live context-window usage (`usage_update`). */
export function mapOpenCodeAcpUpdate(
  params: Record<string, unknown>,
): { events: PartialEvent[]; usage?: OpenCodeAcpUsage } {
  const update = (
    params.update && typeof params.update === 'object' ? params.update : params
  ) as Record<string, unknown>;
  const kind = update.sessionUpdate as string | undefined;

  switch (kind) {
    case 'agent_message_chunk':
    case 'agent_thought_chunk': {
      const chunk = contentText(update.content);
      if (!chunk) return { events: [] };
      return { events: [{ type: 'message', payload: { chunk, final: false } }] };
    }

    case 'usage_update': {
      const usage: OpenCodeAcpUsage = {};
      if (typeof update.used === 'number' && Number.isFinite(update.used)) usage.used = update.used;
      if (typeof update.size === 'number' && Number.isFinite(update.size)) usage.size = update.size;
      const costUsd = extractCostUsd(update.cost);
      if (costUsd !== undefined) usage.costUsd = costUsd;
      return {
        events: [],
        ...(Object.keys(usage).length > 0 ? { usage } : {}),
      };
    }

    case 'tool_call': {
      const id = String(update.toolCallId ?? '');
      const rawInput = (update.rawInput ?? {}) as Record<string, unknown>;
      const meta = (update._meta ?? {}) as Record<string, unknown>;
      const name = String(meta.toolName ?? update.title ?? update.toolCallId ?? 'tool');
      const events: PartialEvent[] = [];
      if (Object.keys(rawInput).length > 0 || update.title) {
        events.push({ type: 'tool_call', payload: { toolUseId: id, name, input: { ...rawInput } } });
      }
      const toolKind = String(update.kind ?? '');
      if (WRITE_KINDS.has(toolKind)) {
        const locations = (update.locations ?? []) as Array<{ path?: string }>;
        for (const loc of locations) {
          if (loc.path) {
            events.push({
              type: 'file_change',
              payload: { path: loc.path, kind: fileKind(toolKind), toolUseId: id },
            });
          }
        }
      }
      events.push(...diffFileChanges(update.content, id));
      return { events };
    }

    case 'tool_call_update': {
      const status = String(update.status ?? '');
      const id = String(update.toolCallId ?? '');
      if (status === 'in_progress') {
        const rawInput = (update.rawInput ?? {}) as Record<string, unknown>;
        if (Object.keys(rawInput).length === 0) return { events: [] };
        const meta = (update._meta ?? {}) as Record<string, unknown>;
        const name = String(meta.toolName ?? update.title ?? id ?? 'tool');
        return {
          events: [{ type: 'tool_call', payload: { toolUseId: id, name, input: { ...rawInput } } }],
        };
      }
      if (status !== 'completed' && status !== 'failed') return { events: [] };
      const content = flattenContent(update.content);
      const events: PartialEvent[] = [
        { type: 'tool_result', payload: { toolUseId: id, content, isError: status === 'failed' } },
        ...diffFileChanges(update.content, id),
      ];
      return { events };
    }

    default:
      return { events: [] };
  }
}

const CHILD_SESSION_META_KEY = 'opencode/child-session';

function mapChildSessionStatus(raw: unknown, fallback: HelperStatus): HelperStatus {
  if (typeof raw !== 'string') return fallback;
  switch (raw.toLowerCase()) {
    case 'running':
    case 'pending':
    case 'started':
    case 'in_progress':
      return 'running';
    case 'completed':
    case 'done':
      return 'completed';
    case 'failed':
    case 'error':
      return 'failed';
    case 'cancelled':
    case 'canceled':
    case 'stopped':
      return 'stopped';
    default:
      return fallback;
  }
}

function extractChildSessionMeta(params: Record<string, unknown>): Record<string, unknown> | null {
  const update = params.update && typeof params.update === 'object'
    ? (params.update as Record<string, unknown>)
    : null;
  const updateMeta = update?._meta && typeof update._meta === 'object'
    ? (update._meta as Record<string, unknown>)
    : null;
  const fromUpdate = updateMeta?.[CHILD_SESSION_META_KEY];
  if (fromUpdate && typeof fromUpdate === 'object' && !Array.isArray(fromUpdate)) {
    return fromUpdate as Record<string, unknown>;
  }
  const paramsMeta = params._meta && typeof params._meta === 'object'
    ? (params._meta as Record<string, unknown>)
    : null;
  const fromParams = paramsMeta?.[CHILD_SESSION_META_KEY];
  if (fromParams && typeof fromParams === 'object' && !Array.isArray(fromParams)) {
    return fromParams as Record<string, unknown>;
  }
  return null;
}

function sameHelperPayload(a: HelperEvent['payload'], b: HelperEvent['payload']): boolean {
  return (
    a.taskId === b.taskId
    && a.label === b.label
    && a.description === b.description
    && a.status === b.status
    && a.startedAt === b.startedAt
    && a.toolUseId === b.toolUseId
    && a.parentTaskId === b.parentTaskId
    && a.summary === b.summary
  );
}

export interface OpenCodeChildSessionTrackerOptions {
  emit: (ev: { type: 'helper'; payload: HelperEvent['payload'] }) => void;
  now?: () => number;
}

export class OpenCodeChildSessionTracker {
  private readonly _tracked = new Map<string, HelperEvent['payload']>();

  constructor(private readonly opts: OpenCodeChildSessionTrackerOptions) {}

  /** Inspects `params._meta?.['opencode/child-session']` (or `update._meta?.['opencode/child-session']`).
   *  Returns true when a child-session helper event was emitted (skips duplicate if AcpSubagentTracker already owns taskId). */
  observe(params: Record<string, unknown>, isTrackedBySubagents?: (id: string) => boolean): boolean {
    const meta = extractChildSessionMeta(params);
    if (!meta) return false;

    const rawId = meta.sessionId ?? meta.id ?? '';
    const taskId = String(rawId).trim();
    if (!taskId) return false;

    if (isTrackedBySubagents?.(taskId)) return false;

    const existing = this._tracked.get(taskId);
    const rawLabel = meta.title ?? meta.agent ?? meta.name;
    const label = rawLabel !== undefined && rawLabel !== null && String(rawLabel).trim() !== ''
      ? String(rawLabel)
      : (existing?.label ?? 'helper');

    const rawDescription = meta.description ?? meta.prompt;
    const description = rawDescription !== undefined && rawDescription !== null
      ? String(rawDescription)
      : (existing?.description ?? '');

    const status = mapChildSessionStatus(meta.status, existing?.status ?? 'running');
    const startedAt = existing?.startedAt ?? (this.opts.now?.() ?? Date.now());

    const rawParent = meta.parentSessionId ?? meta.parentID;
    const parentTaskId = typeof rawParent === 'string' && rawParent.trim() !== ''
      ? rawParent.trim()
      : existing?.parentTaskId;

    const toolUseId = typeof meta.toolCallId === 'string' && meta.toolCallId.trim() !== ''
      ? meta.toolCallId.trim()
      : existing?.toolUseId;

    const summary = typeof meta.summary === 'string'
      ? meta.summary
      : existing?.summary;

    const payload: HelperEvent['payload'] = {
      taskId,
      label,
      description,
      status,
      startedAt,
      ...(toolUseId !== undefined ? { toolUseId } : {}),
      ...(parentTaskId !== undefined ? { parentTaskId } : {}),
      ...(summary !== undefined ? { summary } : {}),
    };

    if (existing && sameHelperPayload(existing, payload)) {
      return false;
    }

    this._tracked.set(taskId, payload);
    this.opts.emit({ type: 'helper', payload: { ...payload } });
    return true;
  }

  /** Marks any still-running child helpers 'stopped' on session end. */
  close(): void {
    for (const [taskId, entry] of this._tracked.entries()) {
      if (entry.status !== 'running') continue;
      const stopped: HelperEvent['payload'] = { ...entry, status: 'stopped' };
      this._tracked.set(taskId, stopped);
      this.opts.emit({ type: 'helper', payload: { ...stopped } });
    }
  }
}
