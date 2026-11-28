import { describe, it, expect } from 'vitest';
import { formatScheduleLabel } from './scheduleLabel.js';

describe('formatScheduleLabel', () => {
  it('appends at HH:MM only when timeOfDay is set', () => {
    expect(formatScheduleLabel('interval', '{"everyMs":604800000}')).toBe('every 7 days');
    expect(formatScheduleLabel('interval', '{"everyMs":604800000,"timeOfDay":"09:00"}')).toBe('every 7 days at 09:00');
    expect(formatScheduleLabel('interval', '{"everyMs":10800000}')).toBe('every 3 hours');
  });
});
