import { csvText } from '../common/csv.js';
import { cancelReasons, periodRange, reasonLabel, reportRows } from './reports.rules.js';

describe('reports (D-037)', () => {
  const now = new Date('2026-12-12T15:30:00Z');

  it('counts today from midnight, and 7 or 30 days including today', () => {
    expect(periodRange('today', now)).toEqual({ from: new Date('2026-12-12T00:00:00Z'), to: now });
    expect(periodRange('week', now).from).toEqual(new Date('2026-12-06T00:00:00Z'));
    expect(periodRange('month', now).from).toEqual(new Date('2026-11-13T00:00:00Z'));
  });

  it('names the customer app reasons; unknown ones are "Something else"', () => {
    expect(reasonLabel('driver_late')).toBe('Waited too long');
    expect(reasonLabel(null)).toBe('No reason given');
    expect(reasonLabel('made_up')).toBe('Something else');
    expect(
      cancelReasons([
        { code: 'other', count: 1 },
        { code: 'made_up', count: 2 },
        { code: 'goods_not_ready', count: 4 },
        { code: 'price', count: 0 },
      ]),
    ).toEqual([
      { reason: 'Goods not ready', count: 4 },
      { reason: 'Something else', count: 3 },
    ]);
  });

  it('writes the three sections as formula-safe rows', () => {
    const rows = reportRows({
      period: 'today',
      byCategory: [{ label: 'Light trucks', bookings: 3 }],
      cancelReasons: [{ reason: 'Wrong truck', count: 1 }],
      routes: [{ route: '=Kaneshie to Kasoa', trips: 2, averageFare: 390.5, averageWaitMin: 13 }],
    });
    expect(csvText(rows).split('\r\n')).toEqual([
      'Section,Name,Count,Average fare (GH₵),Average wait (min)',
      'Bookings by truck category,Light trucks,3,,',
      'Why customers cancelled,Wrong truck,1,,',
      `Busiest routes,"'=Kaneshie to Kasoa",2,390.5,13`,
      '',
    ]);
  });
});
