import { Cron } from 'croner';
import {
  formatIsoLocalInTimezone,
  isTimeOfDay,
  isValidTimezone,
  parseIsoLocalInTimezone,
} from '@tierwyn/shared';

export type ScheduleKind = 'interval' | 'cron' | 'once';

/** Far-future sentinel so exhausted once jobs never re-claim (INTEGER NOT NULL). */
export const ONCE_EXHAUSTED_MS = 8_640_000_000_000_000;

const DAY_MS = 86_400_000;

export interface IntervalExpr {
  everyMs: number;
  /** UTC ms epoch; when omitted, use createdAtMs. Ignored when timeOfDay is set. */
  anchor?: number;
  /** 24h local clock in the job timezone. Omitted / empty → arithmetic path. */
  timeOfDay?: string;
}

export interface OnceExpr {
  atMs: number;
}

export interface NextFireInput {
  scheduleKind: ScheduleKind;
  scheduleExpr: string;
  timezone: string;
  /** Exclusive lower bound — next fire must be strictly greater than this. */
  afterMs: number;
  createdAtMs: number;
}

export function parseIntervalExpr(raw: string): IntervalExpr {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`invalid interval schedule_expr JSON: ${raw}`);
  }
  if (
    typeof parsed !== 'object' || parsed === null ||
    typeof (parsed as IntervalExpr).everyMs !== 'number'
  ) {
    throw new Error('interval schedule_expr must be {"everyMs":number,"anchor"?:number,"timeOfDay"?:string}');
  }
  const obj = parsed as Record<string, unknown>;
  const everyMs = obj.everyMs as number;
  if (!Number.isFinite(everyMs) || everyMs < 1000) {
    throw new Error('interval everyMs must be a finite number >= 1000');
  }
  const anchor = obj.anchor;
  if (anchor !== undefined && (typeof anchor !== 'number' || !Number.isFinite(anchor) || anchor < 0)) {
    throw new Error('interval anchor must be a non-negative ms epoch when provided');
  }
  const clock = obj.timeOfDay;
  let timeOfDay: string | undefined;
  if (clock !== undefined && clock !== null && clock !== '') {
    if (typeof clock !== 'string' || !isTimeOfDay(clock)) {
      throw new Error('interval timeOfDay must be HH:MM (24h)');
    }
    timeOfDay = clock;
  }
  const out: IntervalExpr = { everyMs };
  if (typeof anchor === 'number') out.anchor = anchor;
  if (timeOfDay) out.timeOfDay = timeOfDay;
  return out;
}

export function parseOnceExpr(raw: string): OnceExpr {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`invalid once schedule_expr JSON: ${raw}`);
  }
  if (
    typeof parsed !== 'object' || parsed === null ||
    typeof (parsed as OnceExpr).atMs !== 'number'
  ) {
    throw new Error('once schedule_expr must be {"atMs":number>0}');
  }
  const atMs = (parsed as OnceExpr).atMs;
  if (!Number.isFinite(atMs) || atMs <= 0) {
    throw new Error('once schedule_expr must be {"atMs":number>0}');
  }
  return { atMs };
}

function addOneCivilDate(ymd: string): string {
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
}

/** Next valid local `HH:MM` strictly after `afterMs`. Skips DST gaps. */
function nextWallClockAfter(afterMs: number, timeOfDay: string, tz: string): number {
  let date = formatIsoLocalInTimezone(afterMs, tz).slice(0, 10);
  for (let attempt = 0; attempt < 4; attempt++) {
    const parsed = parseIsoLocalInTimezone(`${date}T${timeOfDay}`, tz);
    if (Number.isFinite(parsed) && parsed > afterMs) return parsed;
    date = addOneCivilDate(date);
  }
  throw new Error('interval timeOfDay could not be resolved in timezone');
}

/**
 * Shift `ms`'s local calendar date by `days` (may be negative) and parse at
 * `timeOfDay`. On a DST gap, take one more civil day toward the step direction
 * (cap 3). Never `ms + days * 86400000`.
 */
function addCivilDays(ms: number, days: number, timeOfDay: string, tz: string): number {
  const local = formatIsoLocalInTimezone(ms, tz);
  const [y, mo, d] = local.slice(0, 10).split('-').map(Number);
  const direction = days >= 0 ? 1 : -1;
  for (let extra = 0; extra < 3; extra++) {
    const isoDate = new Date(Date.UTC(y, mo - 1, d + days + extra * direction))
      .toISOString()
      .slice(0, 10);
    const parsed = parseIsoLocalInTimezone(`${isoDate}T${timeOfDay}`, tz);
    if (Number.isFinite(parsed)) return parsed;
  }
  throw new Error('interval timeOfDay could not be resolved in timezone');
}

function nextDayAlignedFire(
  afterMs: number,
  origin: number,
  everyMs: number,
  timeOfDay: string,
  tz: string,
): number {
  if (afterMs < origin) return origin;
  const n = everyMs / DAY_MS;
  const approx = Math.floor((afterMs - origin) / everyMs);
  let candidate = addCivilDays(origin, approx * n, timeOfDay, tz);
  while (true) {
    const prev = addCivilDays(candidate, -n, timeOfDay, tz);
    if (prev < origin || prev <= afterMs) break;
    candidate = prev;
  }
  while (candidate <= afterMs || candidate < origin) {
    candidate = addCivilDays(candidate, n, timeOfDay, tz);
  }
  return candidate;
}

function nextMsSteppedFire(afterMs: number, origin: number, everyMs: number): number {
  if (afterMs < origin) return origin;
  const steps = Math.floor((afterMs - origin) / everyMs) + 1;
  return origin + steps * everyMs;
}

export function computeNextFireAt(input: NextFireInput): number {
  if (input.scheduleKind === 'interval') {
    const { everyMs, anchor, timeOfDay } = parseIntervalExpr(input.scheduleExpr);
    if (!timeOfDay) {
      const base = anchor ?? input.createdAtMs;
      if (input.afterMs < base) return base;
      const elapsed = input.afterMs - base;
      const steps = Math.floor(elapsed / everyMs) + 1;
      return base + steps * everyMs;
    }
    if (!isValidTimezone(input.timezone)) {
      throw new Error('invalid timezone');
    }
    const origin = nextWallClockAfter(input.createdAtMs, timeOfDay, input.timezone);
    if (everyMs % DAY_MS === 0) {
      return nextDayAlignedFire(input.afterMs, origin, everyMs, timeOfDay, input.timezone);
    }
    return nextMsSteppedFire(input.afterMs, origin, everyMs);
  }

  if (input.scheduleKind === 'once') {
    const { atMs } = parseOnceExpr(input.scheduleExpr);
    return input.afterMs < atMs ? atMs : ONCE_EXHAUSTED_MS;
  }

  // cron — 5-field, interpreted in job timezone
  let cron: Cron;
  try {
    cron = new Cron(input.scheduleExpr, { timezone: input.timezone });
  } catch (err) {
    throw new Error(
      `invalid cron schedule_expr "${input.scheduleExpr}" (tz=${input.timezone}): ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
  const next = cron.nextRun(new Date(input.afterMs + 1)); // strictly after afterMs
  if (!next) throw new Error(`cron produced no next run for "${input.scheduleExpr}"`);
  return next.getTime();
}

export function computeUpcoming(input: NextFireInput & { count: number }): number[] {
  const n = Math.max(0, Math.min(input.count, 50));
  const out: number[] = [];
  let after = input.afterMs;
  for (let i = 0; i < n; i++) {
    const next = computeNextFireAt({ ...input, afterMs: after });
    if (next >= ONCE_EXHAUSTED_MS) break; // exhausted once — don't push sentinel
    out.push(next);
    after = next;
  }
  return out;
}
