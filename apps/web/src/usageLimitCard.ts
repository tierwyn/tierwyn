import type { NormalisedEvent, UsageLimitNotice } from '@tierwyn/shared';

/** The newest usage-limit notice that no later prompt or steer has superseded. */
export function activeUsageLimitEvent(events: readonly NormalisedEvent[]): NormalisedEvent | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.type === 'prompt' || e.type === 'steer') return undefined;
    if (e.type === 'message' && e.payload.spawnMarker?.usageLimit) return e;
  }
  return undefined;
}

export function usageLimitCopy(n: UsageLimitNotice): { title: string; body: string } {
  const at = n.fireAtMs !== undefined ? new Date(n.fireAtMs).toLocaleString() : '';
  const attempt = `(attempt ${n.attempt} of ${n.maxAttempts})`;
  const body = {
    switching: `Continuing on ${n.nextLabel} at ${at} ${attempt}.`,
    waiting: `Waiting for the limit to clear. Resuming at ${at} ${attempt}.`,
    gave_up: `Automatic attempts are used up (limit of ${n.maxAttempts}).`,
    manual: 'This chat was not resumed automatically.',
  }[n.outcome];
  const reset = n.resetsAt !== undefined ? ` Limit resets ${new Date(n.resetsAt).toLocaleString()}.` : '';
  return { title: `${n.label} reached its usage limit`, body: body + reset };
}
