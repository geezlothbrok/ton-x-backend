import {
  BLOCK_DAYS,
  blockEnd,
  DRIVER_STATUSES,
  driverPaperState,
  driverStatus,
  latestComplaintLine,
  likeEscape,
  matchesFilter,
  plateSearch,
  scoreOf,
  STATUS_RANK,
} from './admin-drivers.rules.js';

const NOW = new Date('2026-12-11T09:30:00Z');
const day = (ymd: string) => new Date(`${ymd}T00:00:00Z`);

describe('admin drivers rules (D-030)', () => {
  it('works out the status: blocked, then on a trip, then online, then offline', () => {
    expect(driverStatus({ blocked: true, onTrip: true, online: true })).toBe('blocked');
    expect(driverStatus({ blocked: false, onTrip: true, online: true })).toBe('on_trip');
    // A trip counts even if the phone has gone quiet.
    expect(driverStatus({ blocked: false, onTrip: true, online: false })).toBe('on_trip');
    expect(driverStatus({ blocked: false, onTrip: false, online: true })).toBe('online');
    expect(driverStatus({ blocked: false, onTrip: false, online: false })).toBe('offline');
  });

  it('"online" includes drivers on a trip; the others match their own status', () => {
    expect(matchesFilter('on_trip', 'online')).toBe(true);
    expect(matchesFilter('online', 'online')).toBe(true);
    expect(matchesFilter('offline', 'online')).toBe(false);
    expect(matchesFilter('blocked', 'blocked')).toBe(true);
    expect(matchesFilter('on_trip', 'offline')).toBe(false);
    for (const s of DRIVER_STATUSES) expect(matchesFilter(s, 'all')).toBe(true);
  });

  it('orders on a trip, online, offline, blocked', () => {
    const sorted = [...DRIVER_STATUSES].sort((a, b) => STATUS_RANK[a] - STATUS_RANK[b]);
    expect(sorted).toEqual(['on_trip', 'online', 'offline', 'blocked']);
  });

  it('works out a paper from its end date: ends soon within 12 days, then ended', () => {
    expect(driverPaperState(null, false, NOW)).toBe('valid');
    expect(driverPaperState(day('2027-03-01'), false, NOW)).toBe('valid');
    expect(driverPaperState(day('2026-12-24'), false, NOW)).toBe('valid'); // 13 days
    expect(driverPaperState(day('2026-12-23'), false, NOW)).toBe('ends_soon'); // 12 days
    expect(driverPaperState(day('2026-12-11'), false, NOW)).toBe('ends_soon'); // today
    expect(driverPaperState(day('2026-12-10'), false, NOW)).toBe('ended');
  });

  it('says "checking" while a renewed photo waits, whatever the end date', () => {
    expect(driverPaperState(day('2026-12-15'), true, NOW)).toBe('checking');
    expect(driverPaperState(day('2026-11-01'), true, NOW)).toBe('checking');
  });

  it('ends a 7- or 30-day block by itself and never a block until reviewed', () => {
    expect(blockEnd('7d', NOW)).toEqual(new Date('2026-12-18T09:30:00Z'));
    expect(blockEnd('30d', NOW)).toEqual(new Date('2027-01-10T09:30:00Z'));
    expect(blockEnd('review', NOW)).toBeNull();
    // The driver's notification says the same length (D-030 follow-up).
    expect(BLOCK_DAYS).toEqual({ '7d': 7, '30d': 30, review: null });
  });

  it('rounds the score to one decimal and leaves it empty before any rating', () => {
    expect(scoreOf(4.8666)).toBe(4.9);
    expect(scoreOf(5)).toBe(5);
    expect(scoreOf(null)).toBeNull();
  });

  it('names the newest open complaint by its category', () => {
    expect(latestComplaintLine('Late arrival')).toBe('Open, late arrival');
  });

  it('searches plates without spaces or dashes, and takes % and _ literally', () => {
    expect(plateSearch('gt 4821-24')).toBe('GT482124');
    expect(plateSearch('-')).toBeNull();
    expect(likeEscape('50%_off\\')).toBe('50\\%\\_off\\\\');
  });
});
