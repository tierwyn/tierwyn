import { describe, it, expect } from 'vitest';
import {
  formatIntervalExpr,
  parseIntervalTimeOfDay,
  parseIntervalEveryMs,
} from './duration.js';

describe('formatIntervalExpr', () => {
  it('omits timeOfDay when empty and includes it when set', () => {
    expect(formatIntervalExpr(86_400_000)).toBe('{"everyMs":86400000}');
    expect(formatIntervalExpr(86_400_000, '')).toBe('{"everyMs":86400000}');
    expect(formatIntervalExpr(86_400_000, '09:00')).toBe('{"everyMs":86400000,"timeOfDay":"09:00"}');
  });
});

describe('parseIntervalTimeOfDay', () => {
  it('returns HH:MM or null', () => {
    expect(parseIntervalTimeOfDay('{"everyMs":86400000,"timeOfDay":"09:00"}')).toBe('09:00');
    expect(parseIntervalTimeOfDay('{"everyMs":86400000}')).toBeNull();
  });
});

describe('parseIntervalEveryMs', () => {
  it('still reads everyMs when timeOfDay is present', () => {
    expect(parseIntervalEveryMs('{"everyMs":86400000,"timeOfDay":"09:00"}')).toBe(86_400_000);
  });
});
