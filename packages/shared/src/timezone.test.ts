import { describe, it, expect } from 'vitest';
import {
  formatIsoLocalInTimezone,
  parseIsoLocalInTimezone,
  isValidTimezone,
  isTimeOfDay,
} from './timezone.js';

describe('formatIsoLocalInTimezone', () => {
  it('formats in Europe/London (GMT, winter)', () => {
    // 2026-01-15 09:00 London = 09:00 UTC (GMT)
    const ms = Date.UTC(2026, 0, 15, 9, 0);
    expect(formatIsoLocalInTimezone(ms, 'Europe/London')).toBe('2026-01-15T09:00');
  });

  it('formats in America/New_York (EST, winter)', () => {
    // 2026-01-15 14:00 UTC = 09:00 EST
    const ms = Date.UTC(2026, 0, 15, 14, 0);
    expect(formatIsoLocalInTimezone(ms, 'America/New_York')).toBe('2026-01-15T09:00');
  });
});

describe('parseIsoLocalInTimezone', () => {
  it('round-trips with formatIsoLocalInTimezone', () => {
    const value = '2026-07-25T09:00';
    const ms = parseIsoLocalInTimezone(value, 'Europe/London');
    expect(Number.isFinite(ms)).toBe(true);
    expect(formatIsoLocalInTimezone(ms, 'Europe/London')).toBe(value);
  });

  it('returns the start of the local minute, not an instant later in it', () => {
    // 09:00 EST = 14:00Z exactly — binary search on minute-precision format
    // must not land 14s into the minute.
    expect(parseIsoLocalInTimezone('2026-03-07T09:00', 'America/New_York')).toBe(
      Date.parse('2026-03-07T14:00:00.000Z'),
    );
    expect(parseIsoLocalInTimezone('2026-03-29T09:00', 'Europe/London')).toBe(
      Date.parse('2026-03-29T08:00:00.000Z'),
    );
  });
});

describe('isTimeOfDay', () => {
  it('accepts 24h HH:MM and rejects unpadded, 24:00, 09:60, and seconds', () => {
    expect(isTimeOfDay('09:00')).toBe(true);
    expect(isTimeOfDay('00:00')).toBe(true);
    expect(isTimeOfDay('23:59')).toBe(true);
    expect(isTimeOfDay('9:00')).toBe(false);
    expect(isTimeOfDay('24:00')).toBe(false);
    expect(isTimeOfDay('09:60')).toBe(false);
    expect(isTimeOfDay('09:00:00')).toBe(false);
  });
});

describe('isValidTimezone', () => {
  it('accepts IANA zones', () => {
    expect(isValidTimezone('Europe/London')).toBe(true);
    expect(isValidTimezone('UTC')).toBe(true);
  });

  it('rejects garbage', () => {
    expect(isValidTimezone('Not/A/Zone')).toBe(false);
    expect(isValidTimezone('')).toBe(false);
  });
});
