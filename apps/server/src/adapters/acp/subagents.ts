import type { HelperEvent, HelperStatus } from '@tierwyn/shared';

export const ACP_CLIENT_CAPABILITIES = {
  fs: { readTextFile: false, writeTextFile: false },
  terminal: false,
  subagents: {},
} as const;

export interface AcpSubagentTrackerOptions {
  emit: (ev: { type: 'helper'; payload: HelperEvent['payload'] }) => void;
  now?: () => number;
}

interface TrackedSubagent {
  payload: HelperEvent['payload'];
  cancellable: boolean;
}

function mapStatus(raw: unknown, fallback: HelperStatus): HelperStatus {
  if (typeof raw !== 'string') return fallback;
  switch (raw.toLowerCase()) {
    case 'running':
    case 'pending':
    case 'started':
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

export class AcpSubagentTracker {
  private readonly _tracked = new Map<string, TrackedSubagent>();

  constructor(private readonly opts: AcpSubagentTrackerOptions) {}

  /** Returns true if update.sessionUpdate === 'subagent_update' and was handled. */
  observe(update: Record<string, unknown>): boolean {
    if (update.sessionUpdate !== 'subagent_update') return false;
    const rawId = update.sessionId ?? update.subagentId ?? update.id ?? '';
    const taskId = String(rawId).trim();
    if (!taskId) return false;

    const existing = this._tracked.get(taskId);
    const rawLabel = update.title ?? update.name ?? update.agent;
    const label = rawLabel !== undefined && rawLabel !== null && String(rawLabel) !== ''
      ? String(rawLabel)
      : (existing?.payload.label ?? 'helper');

    const rawDescription = update.description ?? update.prompt;
    const description = rawDescription !== undefined && rawDescription !== null
      ? String(rawDescription)
      : (existing?.payload.description ?? '');

    const status = mapStatus(update.status, existing?.payload.status ?? 'running');
    const startedAt = existing?.payload.startedAt ?? (this.opts.now?.() ?? Date.now());

    const summary = typeof update.summary === 'string'
      ? update.summary
      : existing?.payload.summary;
    const toolUseId = typeof update.toolCallId === 'string'
      ? update.toolCallId
      : existing?.payload.toolUseId;
    const parentTaskId = typeof update.parentSessionId === 'string'
      ? update.parentSessionId
      : existing?.payload.parentTaskId;

    const caps = update.capabilities as { cancel?: unknown } | undefined;
    let cancellable = existing?.cancellable ?? false;
    if (caps && typeof caps === 'object' && 'cancel' in caps) {
      cancellable = caps.cancel === true || (typeof caps.cancel === 'object' && caps.cancel !== null);
    }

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

    this._tracked.set(taskId, { payload, cancellable });
    this.opts.emit({ type: 'helper', payload: { ...payload } });
    return true;
  }

  /** True iff taskId was seen with capabilities.cancel === true and is still running. */
  canCancel(taskId: string): boolean {
    const entry = this._tracked.get(taskId);
    return Boolean(entry && entry.cancellable && entry.payload.status === 'running');
  }

  /** Throws 'helper_not_cancellable' unless canCancel(taskId); else calls sendCancel(taskId). */
  cancel(taskId: string, sendCancel: (childSessionId: string) => void): void {
    if (!this.canCancel(taskId)) {
      throw new Error('helper_not_cancellable');
    }
    sendCancel(taskId);
  }

  /** True if taskId is tracked (used by grok-build to avoid duplicate emits with GrokHelperTracker). */
  has(taskId: string): boolean {
    return this._tracked.has(taskId);
  }

  /** Marks any still-running helpers 'stopped' and emits final snapshots. */
  close(): void {
    for (const entry of this._tracked.values()) {
      if (entry.payload.status !== 'running') continue;
      entry.payload = { ...entry.payload, status: 'stopped' };
      this.opts.emit({ type: 'helper', payload: { ...entry.payload } });
    }
  }
}
