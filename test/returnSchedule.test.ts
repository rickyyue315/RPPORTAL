import { describe, expect, it } from 'vitest';
import { getActiveReturnWindow, isReturnModificationOpen, RETURN_SCHEDULE, RETURN_WINDOWS } from '../src/lib/returnSchedule.js';

describe('return-goods schedule', () => {
  it('shows and enforces all 12 windows of the 2027 table', () => {
    expect(RETURN_SCHEDULE).toHaveLength(12);
    expect(RETURN_SCHEDULE[0]?.key).toBe('2027-01');
    expect(RETURN_SCHEDULE.at(-1)?.key).toBe('2027-12');
    expect(RETURN_WINDOWS).toHaveLength(12);
    expect(getActiveReturnWindow('2027-01-03')).toBeNull();
    expect(getActiveReturnWindow('2027-01-04')?.key).toBe('2027-01');
    expect(getActiveReturnWindow('2027-01-12')?.key).toBe('2027-01');
    expect(getActiveReturnWindow('2027-01-13')).toBeNull();
    expect(getActiveReturnWindow('2027-11-16')?.key).toBe('2027-11');
    expect(getActiveReturnWindow('2027-12-06')?.key).toBe('2027-12');
    expect(getActiveReturnWindow('2027-12-14')?.key).toBe('2027-12');
    expect(getActiveReturnWindow('2027-12-15')).toBeNull();
  });

  it('uses the original application window for modification checks', () => {
    expect(isReturnModificationOpen('2027-01', '2027-01-04')).toBe(true);
    expect(isReturnModificationOpen('2027-01', '2027-01-12')).toBe(true);
    expect(isReturnModificationOpen('2027-01', '2027-01-13')).toBe(false);
    expect(isReturnModificationOpen('2026-12', '2026-12-10')).toBe(false);
  });
});
