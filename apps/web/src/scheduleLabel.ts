import { formatIsoLocalInTimezone } from '@tierwyn/shared';
import { describeCron } from './components/CronBuilderModal.js';
import { parseIntervalEveryMs, parseIntervalTimeOfDay, parseOnceAtMs } from './duration.js';

/** Human duration for interval everyMs (exact units when divisible; otherwise ~approx). */
export function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return `${ms}ms`;
  const unit = (n: number, singular: string, plural: string) =>
    n === 1 ? `1 ${singular}` : `${n} ${plural}`;

  if (ms % 86_400_000 === 0) return unit(ms / 86_400_000, 'day', 'days');
  if (ms % 3_600_000 === 0) return unit(ms / 3_600_000, 'hour', 'hours');
  if (ms % 60_000 === 0) return unit(ms / 60_000, 'minute', 'minutes');
  if (ms % 1000 === 0) return unit(ms / 1000, 'second', 'seconds');

  // Not aligned to a whole unit — show nearest useful measure.
  if (ms >= 86_400_000) {
    const d = ms / 86_400_000;
    return `~${d < 10 ? d.toFixed(1) : Math.round(d)} days`;
  }
  if (ms >= 3_600_000) {
    const h = ms / 3_600_000;
    return `~${h < 10 ? h.toFixed(1) : Math.round(h)} hours`;
  }
  if (ms >= 60_000) {
    const m = ms / 60_000;
    return `~${m < 10 ? m.toFixed(1) : Math.round(m)} minutes`;
  }
  return `~${Math.round(ms / 1000)} seconds`;
}

/**
 * Operator-facing schedule label.
 * interval `{"everyMs":10800000}` → "every 3 hours"
 * interval with clock → "every 7 days at 09:00"
 * once `{"atMs":…}` → "once @ YYYY-MM-DD HH:mm UTC"
 * cron stays as the expression; raw JSON kept for title/tooltip.
 */
export function formatScheduleLabel(
  kind: 'interval' | 'cron' | 'once' | string,
  expr: string,
  timezone = 'UTC',
): string {
  if (kind === 'cron') {
    const trimmed = expr.trim();
    if (!trimmed) return 'cron';
    const { text, valid } = describeCron(trimmed);
    return valid ? text : trimmed;
  }
  if (kind === 'interval') {
    const everyMs = parseIntervalEveryMs(expr);
    if (everyMs != null) {
      const tod = parseIntervalTimeOfDay(expr);
      return tod
        ? `every ${formatDurationMs(everyMs)} at ${tod}`
        : `every ${formatDurationMs(everyMs)}`;
    }
  }
  if (kind === 'once') {
    const atMs = parseOnceAtMs(expr);
    if (atMs != null) {
      return `once @ ${formatIsoLocalInTimezone(atMs, timezone).replace('T', ' ')}`;
    }
  }
  return expr;
}
