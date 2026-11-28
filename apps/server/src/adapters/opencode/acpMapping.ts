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
