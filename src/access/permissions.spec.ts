import { hasAll, PERMISSIONS, ROLE_TEMPLATES, withViews } from './permissions.js';

describe('staff permissions', () => {
  it('adds the "see" permission for every action', () => {
    expect(withViews(['bookings.assign', 'team.manage'])).toEqual([
      'bookings.view',
      'bookings.assign',
      'team.view',
      'team.manage',
    ]);
  });

  it('drops names that are not permissions', () => {
    expect(withViews(['bookings.view', 'root.everything'])).toEqual(['bookings.view']);
  });

  it('owners start with everything; nobody else has team or audit access', () => {
    expect(hasAll(ROLE_TEMPLATES.owner)).toBe(true);
    for (const role of ['dispatcher', 'support', 'finance'] as const) {
      expect(
        ROLE_TEMPLATES[role].some((p) => p.startsWith('team.') || p.startsWith('audit.')),
      ).toBe(false);
    }
  });

  it('matches the role table in the designs', () => {
    expect(ROLE_TEMPLATES.dispatcher).toEqual([
      'live.view',
      'bookings.view',
      'bookings.create',
      'bookings.assign',
      'bookings.adjust',
      'drivers.view',
      'trucks.view',
      'customers.view',
      'support.view',
    ]);
    expect(ROLE_TEMPLATES.finance).toContain('pricing.change');
    expect(ROLE_TEMPLATES.dispatcher).not.toContain('pricing.view');
    expect(ROLE_TEMPLATES.support).toContain('approvals.decide');
    // 42, plus the six campaign permissions (D-062).
    expect(PERMISSIONS).toHaveLength(48);
    expect(ROLE_TEMPLATES.finance).toContain('campaigns.view');
    expect(ROLE_TEMPLATES.finance).not.toContain('campaigns.launch');
  });
});
