import { describe, it, expect } from 'vitest';
import { formatIsoLocalInTimezone } from '@tierwyn/shared';
import {
  computeNextFireAt, computeUpcoming, parseIntervalExpr, parseOnceExpr, ONCE_EXHAUSTED_MS,
} from './nextFire.js';

describe('computeNextFireAt — interval', () => {
  it('anchors from createdAt when anchor omitted', () => {
    const createdAtMs = Date.parse('2026-07-17T09:00:00.000Z');
    const afterMs = createdAtMs; // just created
    const next = computeNextFireAt({
      scheduleKind: 'interval',
      scheduleExpr: JSON.stringify({ everyMs: 3_600_000 }),
      timezone: 'UTC',
      afterMs,
      createdAtMs,
    });
    expect(next).toBe(createdAtMs + 3_600_000);
  });

  it('skips past intervals so next is strictly after afterMs', () => {
    const createdAtMs = Date.parse('2026-07-17T09:00:00.000Z');
    const afterMs = Date.parse('2026-07-17T12:30:00.000Z');
    const next = computeNextFireAt({
      scheduleKind: 'interval',
      scheduleExpr: JSON.stringify({ everyMs: 3_600_000 }),
      timezone: 'UTC',
      afterMs,
      createdAtMs,
    });
    // 09, 10, 11, 12, 13 → first strictly after 12:30 is 13:00
    expect(next).toBe(Date.parse('2026-07-17T13:00:00.000Z'));
  });
});

describe('computeNextFireAt — cron + timezone', () => {
  it('interprets 5-field cron in the job timezone', () => {
    // 0 9 * * 1-5 = 09:00 Mon–Fri in America/New_York
    const afterMs = Date.parse('2026-07-17T12:00:00.000Z'); // Friday 08:00 EDT
    const next = computeNextFireAt({
      scheduleKind: 'cron',
      scheduleExpr: '0 9 * * 1-5',
      timezone: 'America/New_York',
      afterMs,
      createdAtMs: afterMs,
    });
    // Still Friday morning → 09:00 EDT = 13:00 UTC
    expect(next).toBe(Date.parse('2026-07-17T13:00:00.000Z'));
  });

  it('rolls to next weekday after Friday 09:00 ET', () => {
    const afterMs = Date.parse('2026-07-17T13:00:00.000Z'); // exactly Friday 09:00 ET
    const next = computeNextFireAt({
      scheduleKind: 'cron',
      scheduleExpr: '0 9 * * 1-5',
      timezone: 'America/New_York',
      afterMs,
      createdAtMs: afterMs,
    });
    // Monday 09:00 EDT
    expect(next).toBe(Date.parse('2026-07-20T13:00:00.000Z'));
  });
});

describe('computeUpcoming', () => {
  it('returns up to count future fires', () => {
    const afterMs = Date.parse('2026-07-17T00:00:00.000Z');
    const list = computeUpcoming({
      scheduleKind: 'interval',
      scheduleExpr: JSON.stringify({ everyMs: 60_000, anchor: afterMs }),
      timezone: 'UTC',
      afterMs,
      createdAtMs: afterMs,
      count: 5,
    });
    expect(list).toHaveLength(5);
    expect(list[0]).toBe(afterMs + 60_000);
    expect(list[4]).toBe(afterMs + 5 * 60_000);
  });
});

describe('computeNextFireAt — once', () => {
  const atMs = Date.parse('2026-07-27T15:40:00.000Z');

  it('returns atMs when afterMs < atMs', () => {
    const next = computeNextFireAt({
      scheduleKind: 'once',
      scheduleExpr: JSON.stringify({ atMs }),
      timezone: 'UTC',
      afterMs: atMs - 1,
      createdAtMs: atMs - 60_000,
    });
    expect(next).toBe(atMs);
  });

  it('returns ONCE_EXHAUSTED_MS when afterMs >= atMs', () => {
    const next = computeNextFireAt({
      scheduleKind: 'once',
      scheduleExpr: JSON.stringify({ atMs }),
      timezone: 'UTC',
      afterMs: atMs,
      createdAtMs: atMs - 60_000,
    });
    expect(next).toBe(ONCE_EXHAUSTED_MS);
  });
});

describe('parseOnceExpr', () => {
  it('accepts valid {atMs}', () => {
    expect(parseOnceExpr(JSON.stringify({ atMs: 1_700_000_000_000 }))).toEqual({
      atMs: 1_700_000_000_000,
    });
  });

  it('rejects empty object', () => {
    expect(() => parseOnceExpr('{}')).toThrow(/atMs/);
  });

  it('rejects non-positive atMs', () => {
    expect(() => parseOnceExpr(JSON.stringify({ atMs: -1 }))).toThrow(/atMs/);
    expect(() => parseOnceExpr(JSON.stringify({ atMs: 0 }))).toThrow(/atMs/);
  });

  it('rejects non-JSON', () => {
    expect(() => parseOnceExpr('not json')).toThrow(/JSON/i);
  });
});

describe('computeUpcoming — once', () => {
  it('returns a single upcoming fire (no sentinel)', () => {
    const atMs = Date.parse('2026-07-27T15:40:00.000Z');
    const list = computeUpcoming({
      scheduleKind: 'once',
      scheduleExpr: JSON.stringify({ atMs }),
      timezone: 'UTC',
      afterMs: atMs - 1,
      createdAtMs: atMs - 60_000,
      count: 5,
    });
    expect(list).toEqual([atMs]);
  });

  it('returns empty when already exhausted', () => {
    const atMs = Date.parse('2026-07-27T15:40:00.000Z');
    const list = computeUpcoming({
      scheduleKind: 'once',
      scheduleExpr: JSON.stringify({ atMs }),
      timezone: 'UTC',
      afterMs: atMs,
      createdAtMs: atMs - 60_000,
      count: 5,
    });
    expect(list).toEqual([]);
  });
});

describe('parseIntervalExpr — timeOfDay', () => {
  it('parseIntervalExpr omits empty timeOfDay', () => {
    expect(parseIntervalExpr(JSON.stringify({ everyMs: 3_600_000, timeOfDay: '' }))).toEqual({
      everyMs: 3_600_000,
    });
    expect(parseIntervalExpr(JSON.stringify({ everyMs: 3_600_000 }))).toEqual({
      everyMs: 3_600_000,
    });
    expect(parseIntervalExpr(JSON.stringify({ everyMs: 3_600_000, timeOfDay: '' }))).not.toHaveProperty('timeOfDay');
  });

  it('parseIntervalExpr accepts HH:MM', () => {
    expect(parseIntervalExpr(JSON.stringify({ everyMs: 86_400_000, timeOfDay: '09:00' }))).toEqual({
      everyMs: 86_400_000,
      timeOfDay: '09:00',
    });
  });

  it('parseIntervalExpr rejects invalid timeOfDay', () => {
    for (const timeOfDay of ['9:00', '24:00', '09:60', '09:00:00', 9] as const) {
      expect(() => parseIntervalExpr(JSON.stringify({ everyMs: 86_400_000, timeOfDay }))).toThrow(/timeOfDay/);
    }
  });
});

describe('computeNextFireAt — interval timeOfDay', () => {
  it('interval with timeOfDay first fire is next clock not createdAt+everyMs', () => {
    const createdAtMs = Date.parse('2026-07-17T08:00:00.000Z');
    const next = computeNextFireAt({
      scheduleKind: 'interval',
      scheduleExpr: JSON.stringify({ everyMs: 604_800_000, timeOfDay: '09:00' }),
      timezone: 'UTC',
      afterMs: createdAtMs,
      createdAtMs,
    });
    expect(next).toBe(Date.parse('2026-07-17T09:00:00.000Z'));
  });

  it('every 7 days at 09:00 stays 09:00 across US DST', () => {
    const createdAtMs = Date.parse('2026-03-06T17:00:00.000Z'); // Friday 12:00 EST
    const first = computeNextFireAt({
      scheduleKind: 'interval',
      scheduleExpr: JSON.stringify({ everyMs: 7 * 86_400_000, timeOfDay: '09:00' }),
      timezone: 'America/New_York',
      afterMs: createdAtMs,
      createdAtMs,
    });
    expect(first).toBe(Date.parse('2026-03-07T14:00:00.000Z')); // Sat 09:00 EST
    const second = computeNextFireAt({
      scheduleKind: 'interval',
      scheduleExpr: JSON.stringify({ everyMs: 7 * 86_400_000, timeOfDay: '09:00' }),
      timezone: 'America/New_York',
      afterMs: first,
      createdAtMs,
    });
    expect(second).toBe(Date.parse('2026-03-14T13:00:00.000Z')); // Sat 09:00 EDT, not 14:00Z
  });

  it('daily 09:00 Europe/London stays 09:00 across BST start', () => {
    const createdAtMs = Date.parse('2026-03-27T08:00:00.000Z');
    const expr = JSON.stringify({ everyMs: 86_400_000, timeOfDay: '09:00' });
    const first = computeNextFireAt({
      scheduleKind: 'interval',
      scheduleExpr: expr,
      timezone: 'Europe/London',
      afterMs: createdAtMs,
      createdAtMs,
    });
    expect(first).toBe(Date.parse('2026-03-27T09:00:00.000Z'));
    const second = computeNextFireAt({
      scheduleKind: 'interval',
      scheduleExpr: expr,
      timezone: 'Europe/London',
      afterMs: first,
      createdAtMs,
    });
    expect(second).toBe(Date.parse('2026-03-28T09:00:00.000Z'));
    const third = computeNextFireAt({
      scheduleKind: 'interval',
      scheduleExpr: expr,
      timezone: 'Europe/London',
      afterMs: second,
      createdAtMs,
    });
    expect(third).toBe(Date.parse('2026-03-29T08:00:00.000Z')); // 09:00 BST
  });

  it('sub-day timeOfDay uses ms steps after origin', () => {
    const createdAtMs = Date.parse('2026-07-17T08:00:00.000Z');
    const expr = JSON.stringify({ everyMs: 21_600_000, timeOfDay: '09:00' });
    const first = computeNextFireAt({
      scheduleKind: 'interval',
      scheduleExpr: expr,
      timezone: 'UTC',
      afterMs: createdAtMs,
      createdAtMs,
    });
    expect(first).toBe(Date.parse('2026-07-17T09:00:00.000Z'));
    const second = computeNextFireAt({
      scheduleKind: 'interval',
      scheduleExpr: expr,
      timezone: 'UTC',
      afterMs: first,
      createdAtMs,
    });
    expect(second).toBe(Date.parse('2026-07-17T15:00:00.000Z'));
  });

  it('omitted timeOfDay still arithmetic from createdAt', () => {
    const createdAtMs = Date.parse('2026-07-17T09:00:00.000Z');
    const next = computeNextFireAt({
      scheduleKind: 'interval',
      scheduleExpr: JSON.stringify({ everyMs: 3_600_000 }),
      timezone: 'UTC',
      afterMs: createdAtMs,
      createdAtMs,
    });
    expect(next).toBe(Date.parse('2026-07-17T10:00:00.000Z'));
  });

  it('anchor is ignored when timeOfDay is set', () => {
    const createdAtMs = Date.parse('2026-07-17T08:00:00.000Z');
    const withAnchor = computeNextFireAt({
      scheduleKind: 'interval',
      scheduleExpr: JSON.stringify({
        everyMs: 604_800_000,
        timeOfDay: '09:00',
        anchor: Date.parse('2026-01-01T00:00:00.000Z'),
      }),
      timezone: 'UTC',
      afterMs: createdAtMs,
      createdAtMs,
    });
    const withoutAnchor = computeNextFireAt({
      scheduleKind: 'interval',
      scheduleExpr: JSON.stringify({ everyMs: 604_800_000, timeOfDay: '09:00' }),
      timezone: 'UTC',
      afterMs: createdAtMs,
      createdAtMs,
    });
    expect(withAnchor).toBe(withoutAnchor);
    expect(withAnchor).toBe(Date.parse('2026-07-17T09:00:00.000Z'));
  });

  it('spring-forward gap 02:30 skips the missing civil time', () => {
    const createdAtMs = Date.parse('2026-03-07T10:00:00.000Z'); // Sat 05:00 EST
    const next = computeNextFireAt({
      scheduleKind: 'interval',
      scheduleExpr: JSON.stringify({ everyMs: 86_400_000, timeOfDay: '02:30' }),
      timezone: 'America/New_York',
      afterMs: createdAtMs,
      createdAtMs,
    });
    expect(formatIsoLocalInTimezone(next, 'America/New_York')).toBe('2026-03-09T02:30');
  });

  function chainFires(input: {
    scheduleKind: 'interval';
    scheduleExpr: string;
    timezone: string;
    afterMs: number;
    createdAtMs: number;
  }, count: number): number[] {
    const out: number[] = [];
    let afterMs = input.afterMs;
    for (let i = 0; i < count; i++) {
      const next = computeNextFireAt({ ...input, afterMs });
      out.push(next);
      afterMs = next;
    }
    return out;
  }

  it('weekly 02:30 NY skips the DST gap without leaving Sunday', () => {
    const tz = 'America/New_York';
    const createdAtMs = Date.parse('2026-03-01T06:00:00.000Z'); // Sun Mar 1 01:00 EST
    const fires = chainFires({
      scheduleKind: 'interval',
      scheduleExpr: JSON.stringify({ everyMs: 7 * 86_400_000, timeOfDay: '02:30' }),
      timezone: tz,
      afterMs: createdAtMs,
      createdAtMs,
    }, 4);
    const local = fires.map((ms) => formatIsoLocalInTimezone(ms, tz));
    expect(local).toEqual([
      '2026-03-01T02:30',
      '2026-03-15T02:30',
      '2026-03-22T02:30',
      '2026-03-29T02:30',
    ]);
    expect(local).not.toContain('2026-03-08T02:30');
    expect(local).not.toContain('2026-03-09T02:30');
    expect(local).not.toContain('2026-03-16T02:30');
  });

  it('every 2 days 02:30 NY skips the gap and stays on even dates', () => {
    const tz = 'America/New_York';
    const createdAtMs = Date.parse('2026-03-06T06:00:00.000Z'); // Fri Mar 6 01:00 EST
    const fires = chainFires({
      scheduleKind: 'interval',
      scheduleExpr: JSON.stringify({ everyMs: 2 * 86_400_000, timeOfDay: '02:30' }),
      timezone: tz,
      afterMs: createdAtMs,
      createdAtMs,
    }, 4);
    const local = fires.map((ms) => formatIsoLocalInTimezone(ms, tz));
    expect(local).toEqual([
      '2026-03-06T02:30',
      '2026-03-10T02:30',
      '2026-03-12T02:30',
      '2026-03-14T02:30',
    ]);
    expect(local).not.toContain('2026-03-08T02:30');
    expect(local).not.toContain('2026-03-09T02:30');
    expect(local).not.toContain('2026-03-11T02:30');
  });

  it('invalid timezone with timeOfDay throws', () => {
    expect(() => computeNextFireAt({
      scheduleKind: 'interval',
      scheduleExpr: JSON.stringify({ everyMs: 86_400_000, timeOfDay: '09:00' }),
      timezone: 'Not/A/Zone',
      afterMs: Date.parse('2026-07-17T08:00:00.000Z'),
      createdAtMs: Date.parse('2026-07-17T08:00:00.000Z'),
    })).toThrow(/timezone/i);
  });

  it('computeUpcoming day-aligned timeOfDay stays on 09:00 local', () => {
    const createdAtMs = Date.parse('2026-03-06T17:00:00.000Z');
    const list = computeUpcoming({
      scheduleKind: 'interval',
      scheduleExpr: JSON.stringify({ everyMs: 7 * 86_400_000, timeOfDay: '09:00' }),
      timezone: 'America/New_York',
      afterMs: createdAtMs,
      createdAtMs,
      count: 3,
    });
    expect(list).toHaveLength(3);
    for (const ms of list) {
      expect(formatIsoLocalInTimezone(ms, 'America/New_York')).toMatch(/T09:00$/);
    }
  });
});

describe('validation', () => {
  it('rejects everyMs < 1000', () => {
    expect(() => computeNextFireAt({
      scheduleKind: 'interval',
      scheduleExpr: JSON.stringify({ everyMs: 500 }),
      timezone: 'UTC',
      afterMs: Date.now(),
      createdAtMs: Date.now(),
    })).toThrow(/everyMs/i);
  });

  it('rejects invalid cron', () => {
    expect(() => computeNextFireAt({
      scheduleKind: 'cron',
      scheduleExpr: 'not a cron',
      timezone: 'UTC',
      afterMs: Date.now(),
      createdAtMs: Date.now(),
    })).toThrow();
  });
});
