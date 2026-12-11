import {
  iconOf,
  isDay,
  isNewFor,
  isOfficialUrl,
  NEW_DAYS,
  nextVersions,
  ruleChanges,
  ruleProblem,
  statusOf,
  tidy,
  type RuleText,
} from './road-rules.rules.js';

const text = (): RuleText => ({
  title: 'Speed limits',
  summary: 'Goods vehicles keep to 50 km/h in towns.',
  whatToDo: 'Slow down in towns.',
  appliesTo: 'All goods vehicles',
  inForceFrom: '2027-01-01',
  penalty: 'GH₵ 500 and points',
  sourceUrl: 'https://dvla.gov.gh/rules/speed',
});

describe('road rules (D-037)', () => {
  it('takes only https pages on gov.gh sites', () => {
    expect(isOfficialUrl('https://dvla.gov.gh/x')).toBe(true);
    expect(isOfficialUrl('https://highways.gov.gh/x')).toBe(true);
    expect(isOfficialUrl('https://gov.gh')).toBe(true);
    expect(isOfficialUrl('http://dvla.gov.gh/x')).toBe(false);
    expect(isOfficialUrl('https://dvla.gov.gh.evil.com/x')).toBe(false);
    expect(isOfficialUrl('https://notgov.gh/x')).toBe(false);
    expect(isOfficialUrl('https://me:pw@dvla.gov.gh/x')).toBe(false);
    expect(isOfficialUrl('dvla.gov.gh')).toBe(false);
  });

  it('checks the day and every field', () => {
    expect(isDay('2027-02-28')).toBe(true);
    expect(isDay('2027-02-30')).toBe(false);
    expect(isDay('1/2/2027')).toBe(false);
    expect(ruleProblem(text())).toBeNull();
    expect(ruleProblem({ ...text(), summary: '' })).toEqual({ code: 'INVALID', field: 'summary' });
    expect(ruleProblem({ ...text(), title: 'x'.repeat(81) })).toEqual({
      code: 'INVALID',
      field: 'title',
    });
    expect(ruleProblem({ ...text(), inForceFrom: '' })).toEqual({
      code: 'INVALID',
      field: 'inForceFrom',
    });
    expect(ruleProblem({ ...text(), sourceUrl: 'https://example.com' })).toEqual({
      code: 'NOT_OFFICIAL',
      field: 'sourceUrl',
    });
  });

  it('tidies spaces', () => {
    expect(tidy({ ...text(), title: '  Speed   limits ', summary: ' a\nb ' })).toMatchObject({
      title: 'Speed limits',
      summary: 'a\nb',
    });
  });

  it('asks every driver again when a publish needs confirming', () => {
    const now = new Date('2026-12-12T10:00:00Z');
    expect(nextVersions(null, true, now)).toEqual({
      version: 1,
      confirmVersion: 1,
      confirmFrom: now,
    });
    const before = { version: 3, confirmVersion: 2, confirmFrom: new Date('2026-11-01') };
    expect(nextVersions(before, true, now)).toEqual({
      version: 4,
      confirmVersion: 4,
      confirmFrom: now,
    });
    expect(nextVersions(before, false, now)).toEqual({
      version: 4,
      confirmVersion: 2,
      confirmFrom: before.confirmFrom,
    });
  });

  it('is new for a driver until they confirm the version, never for stand-in wording', () => {
    const r = { draft: false, mustConfirm: true, confirmVersion: 4, confirmFrom: new Date() };
    expect(isNewFor(r, null)).toBe(true);
    expect(isNewFor(r, 3)).toBe(true);
    expect(isNewFor(r, 4)).toBe(false);
    expect(isNewFor({ ...r, mustConfirm: false }, null)).toBe(false);
    expect(isNewFor({ ...r, draft: true }, null)).toBe(false);
  });

  it('shows New on ARules for a while, until every driver confirmed', () => {
    const now = new Date('2026-12-12T10:00:00Z');
    const r = { draft: false, mustConfirm: true, confirmVersion: 1, confirmFrom: now };
    expect(statusOf(r, 3, 10, now)).toBe('new');
    expect(statusOf(r, 10, 10, now)).toBe('live');
    const old = new Date(now.getTime() - NEW_DAYS * 86_400_000);
    expect(statusOf({ ...r, confirmFrom: old }, 3, 10, now)).toBe('live');
    expect(statusOf({ ...r, mustConfirm: false }, 0, 10, now)).toBe('live');
  });

  it('describes a publish in plain words', () => {
    const before = {
      ...text(),
      inForceFrom: null,
      sourceUrl: null,
      penalty: 'To be confirmed',
      draft: true,
      mustConfirm: false,
    };
    expect(ruleChanges(before, { ...text(), mustConfirm: true })).toEqual([
      { field: 'draft', label: 'Wording', before: 'Stand-in', after: 'Official' },
      { field: 'inForceFrom', label: 'In force from', before: null, after: '2027-01-01' },
      {
        field: 'penalty',
        label: 'Penalty',
        before: 'To be confirmed',
        after: 'GH₵ 500 and points',
      },
      {
        field: 'sourceUrl',
        label: 'Source',
        before: null,
        after: 'https://dvla.gov.gh/rules/speed',
      },
      { field: 'mustConfirm', label: 'Drivers must confirm', before: 'No', after: 'Yes' },
    ]);
    expect(ruleChanges(null, { ...text(), mustConfirm: false })).toHaveLength(8);
  });

  it('falls back to the road icon', () => {
    expect(iconOf('clock')).toBe('clock');
    expect(iconOf('rocket')).toBe('road');
  });
});
