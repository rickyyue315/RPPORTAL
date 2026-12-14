import { describe, expect, it } from 'vitest';
import { isPublicWriteSuspended, isPublicWriteSuspendedFor } from '../src/middleware/publicWriteSuspension.js';

const settings = {
  enabled: true,
  suspendAt: '2026-08-11T23:59:59+08:00',
  urgentReopened: false,
  salesReopened: false,
} as const;

const afterCutoff = new Date('2026-12-14T10:00:00+08:00');

describe('public write suspension', () => {
  it('stays open immediately before the independent cutoff', () => {
    expect(isPublicWriteSuspended(new Date('2026-08-11T23:59:58+08:00'), settings)).toBe(false);
  });

  it('blocks exactly at the independent cutoff', () => {
    expect(isPublicWriteSuspended(new Date('2026-08-11T23:59:59+08:00'), settings)).toBe(true);
  });

  it('continues blocking after the cutoff', () => {
    expect(isPublicWriteSuspended(new Date('2026-08-12T00:00:01+08:00'), settings)).toBe(true);
  });

  it('can be reopened without changing the cutoff', () => {
    expect(isPublicWriteSuspended(new Date('2026-08-12T00:00:01+08:00'), { ...settings, enabled: false })).toBe(false);
  });

  it('lets Urgent Order through after cutoff when urgentReopened is true', () => {
    expect(isPublicWriteSuspendedFor('urgent', afterCutoff, { ...settings, urgentReopened: true })).toBe(false);
  });

  it('lets 突發性銷售 through after cutoff when salesReopened is true', () => {
    expect(isPublicWriteSuspendedFor('sales', afterCutoff, { ...settings, salesReopened: true })).toBe(false);
  });

  it('keeps 行貨退貨 paused even when Urgent and 突發性銷售 are reopened', () => {
    const reopened = { ...settings, urgentReopened: true, salesReopened: true };
    expect(isPublicWriteSuspendedFor('return', afterCutoff, reopened)).toBe(true);
    expect(isPublicWriteSuspendedFor('default', afterCutoff, reopened)).toBe(true);
  });

  it('blocks Urgent and 突發性銷售 again when their reopen flags are off', () => {
    expect(isPublicWriteSuspendedFor('urgent', afterCutoff, settings)).toBe(true);
    expect(isPublicWriteSuspendedFor('sales', afterCutoff, settings)).toBe(true);
  });
});
