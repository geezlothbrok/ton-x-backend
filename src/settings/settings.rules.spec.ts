import {
  DEFAULT_SETTINGS,
  REGION_LIST,
  regionsOf,
  settingsChanges,
  settingsProblem,
  valuesOf,
  type SettingsInput,
} from './settings.rules.js';

const good = (): SettingsInput => ({
  regions: REGION_LIST.map((r) => ({ id: r.id, on: true })),
  firstSearchKm: 10,
  acceptSeconds: 20,
  widestSearchKm: 25,
  feesDueDay: 1,
  maxDiscount: 500,
  supportPhone: null,
  completedTargetPct: 90,
  pickupTargetMin: 15,
  secondAdminOver: 500,
});

describe('settings rules (D-037)', () => {
  it('lists the 16 regions with tidy ids', () => {
    expect(REGION_LIST).toHaveLength(16);
    expect(REGION_LIST[0]).toEqual({ id: 'greater-accra', name: 'Greater Accra' });
    expect(REGION_LIST.find((r) => r.name === 'Western North')?.id).toBe('western-north');
  });

  it('accepts the starting values and gives back the stored ones', () => {
    expect(settingsProblem(good())).toBeNull();
    expect(valuesOf(good())).toEqual(DEFAULT_SETTINGS);
  });

  it('refuses values out of range, with the field', () => {
    const bad = (patch: Partial<SettingsInput>) => settingsProblem({ ...good(), ...patch });
    expect(bad({ firstSearchKm: 0 })).toEqual({ code: 'INVALID', field: 'firstSearchKm' });
    expect(bad({ firstSearchKm: 21 })).toEqual({ code: 'INVALID', field: 'firstSearchKm' });
    expect(bad({ acceptSeconds: 9 })).toEqual({ code: 'INVALID', field: 'acceptSeconds' });
    expect(bad({ acceptSeconds: 61 })).toEqual({ code: 'INVALID', field: 'acceptSeconds' });
    expect(bad({ widestSearchKm: 101 })).toEqual({ code: 'INVALID', field: 'widestSearchKm' });
    expect(bad({ maxDiscount: 9 })).toEqual({ code: 'INVALID', field: 'maxDiscount' });
    expect(bad({ maxDiscount: 501 })).toEqual({ code: 'INVALID', field: 'maxDiscount' });
    expect(bad({ maxDiscount: 10.5 })).toEqual({ code: 'INVALID', field: 'maxDiscount' });
    expect(bad({ firstSearchKm: 20, widestSearchKm: 20 })).toEqual({
      code: 'INVALID',
      field: 'widestSearchKm',
    });
    expect(bad({ feesDueDay: 7 })).toEqual({ code: 'INVALID', field: 'feesDueDay' });
    expect(bad({ supportPhone: '0241234567' })).toEqual({
      code: 'INVALID',
      field: 'supportPhone',
    });
    expect(bad({ supportPhone: '+233241234567' })).toBeNull();
  });

  it('checks the targets and the second-admin limit (D-066 follow-up)', () => {
    const bad = (patch: Partial<SettingsInput>) => settingsProblem({ ...good(), ...patch });
    expect(bad({ completedTargetPct: 49 })).toEqual({
      code: 'INVALID',
      field: 'completedTargetPct',
    });
    expect(bad({ completedTargetPct: 101 })).toEqual({
      code: 'INVALID',
      field: 'completedTargetPct',
    });
    expect(bad({ completedTargetPct: 92.5 })).toEqual({
      code: 'INVALID',
      field: 'completedTargetPct',
    });
    expect(bad({ completedTargetPct: 100 })).toBeNull();
    expect(bad({ pickupTargetMin: 4 })).toEqual({ code: 'INVALID', field: 'pickupTargetMin' });
    expect(bad({ pickupTargetMin: 61 })).toEqual({ code: 'INVALID', field: 'pickupTargetMin' });
    expect(bad({ pickupTargetMin: 5 })).toBeNull();
    expect(bad({ secondAdminOver: -1 })).toEqual({ code: 'INVALID', field: 'secondAdminOver' });
    expect(bad({ secondAdminOver: 5001 })).toEqual({ code: 'INVALID', field: 'secondAdminOver' });
    expect(bad({ secondAdminOver: 0 })).toBeNull();
    expect(valuesOf({ ...good(), secondAdminOver: 1200 }).secondAdminOverP).toBe(120_000);
  });

  it('needs every region once and at least one on', () => {
    const g = good();
    expect(settingsProblem({ ...g, regions: g.regions.slice(1) })).toEqual({
      code: 'INVALID',
      field: 'regions',
    });
    expect(
      settingsProblem({ ...g, regions: [...g.regions.slice(1), { id: 'mars', on: true }] }),
    ).toEqual({ code: 'INVALID', field: 'regions' });
    expect(settingsProblem({ ...g, regions: g.regions.map((r) => ({ ...r, on: false })) })).toEqual(
      { code: 'NO_REGION' },
    );
  });

  it('stores regions turned off and shows every region', () => {
    const g = good();
    g.regions[4] = { ...g.regions[4], on: false }; // Western
    const v = valuesOf(g);
    expect(v.regionsOff).toEqual(['western']);
    expect(regionsOf(v.regionsOff).find((r) => r.id === 'western')).toEqual({
      id: 'western',
      name: 'Western',
      on: false,
    });
  });

  it('describes every change in plain words, before and after', () => {
    const after = { ...DEFAULT_SETTINGS, regionsOff: ['northern'], maxDiscountP: 20_000 };
    after.feesDueDay = 5;
    after.supportPhone = '+233241234567';
    expect(settingsChanges(DEFAULT_SETTINGS, after)).toEqual([
      { field: 'regions.northern', label: 'Northern region', before: 'On', after: 'Off' },
      {
        field: 'feesDueDay',
        label: 'Driver fees due',
        before: 'Every Monday',
        after: 'Every Friday',
      },
      {
        field: 'maxDiscount',
        label: 'Most discount on one trip',
        before: 'GH₵ 500',
        after: 'GH₵ 200',
      },
      { field: 'supportPhone', label: 'Support phone', before: 'Not set', after: '+233241234567' },
    ]);
    expect(
      settingsChanges(DEFAULT_SETTINGS, {
        ...DEFAULT_SETTINGS,
        completedTargetPct: 85,
        pickupTargetMin: 20,
        secondAdminOverP: 100_000,
      }),
    ).toEqual([
      {
        field: 'completedTargetPct',
        label: 'Completed target for drivers',
        before: '90%',
        after: '85%',
      },
      { field: 'pickupTargetMin', label: 'Pickup wait target', before: '15 min', after: '20 min' },
      {
        field: 'secondAdminOver',
        label: 'Second admin needed over',
        before: 'GH₵ 500',
        after: 'GH₵ 1000',
      },
    ]);
    expect(settingsChanges(DEFAULT_SETTINGS, { ...DEFAULT_SETTINGS })).toEqual([]);
  });
});
