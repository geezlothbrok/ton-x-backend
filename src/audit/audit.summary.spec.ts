import { summaryOf, type SummaryInput } from './audit.summary.js';

const base: SummaryInput = {
  action: 'customer.blocked',
  actorType: 'admin',
  actorId: 'staff-1',
  resourceType: 'customer',
  resourceId: 'cust-1',
  resourceName: 'Ama Owusu',
  reason: null,
  changes: [],
};

describe('audit summaries (D-035)', () => {
  it('describes what happened in plain words', () => {
    expect(summaryOf(base)).toBe('Blocked Ama Owusu');
    expect(
      summaryOf({
        ...base,
        action: 'staff.invited',
        resourceType: 'staff',
        resourceName: 'Efua Mensah',
        changes: [{ field: 'role', label: 'Starts as', before: null, after: 'Support' }],
      }),
    ).toBe('Invited Efua Mensah as Support');
    expect(summaryOf({ ...base, action: 'customer.profile_changed', actorId: 'cust-1' })).toBe(
      'Changed their profile',
    );
    expect(
      summaryOf({
        ...base,
        action: 'driver.renewal_checked',
        resourceType: 'driver',
        resourceName: 'Kofi Boateng',
        changes: [
          {
            field: 'insurance',
            label: 'Insurance',
            before: 'New photo waiting',
            after: 'Looks right',
          },
        ],
      }),
    ).toBe('Marked the new insurance of Kofi Boateng: Looks right');
    expect(
      summaryOf({
        ...base,
        action: 'driver.paper_renewed',
        changes: [
          { field: 'licence', label: 'Driver licence', before: null, after: 'x', personal: true },
        ],
      }),
    ).toBe('Sent a new driver licence for checking');
    const driver = { ...base, resourceType: 'driver', resourceName: 'Kwame Mensah' };
    expect(
      summaryOf({
        ...driver,
        action: 'driver.blocked',
        changes: [
          { field: 'status', label: 'Status', before: 'Active', after: 'Blocked for 7 days' },
        ],
      }),
    ).toBe('Blocked Kwame Mensah for 7 days');
    expect(summaryOf({ ...driver, action: 'driver.blocked' })).toBe('Blocked Kwame Mensah');
    expect(summaryOf({ ...driver, action: 'driver.unblocked' })).toBe(
      'Lifted the block on Kwame Mensah',
    );
    const price = { ...base, action: 'pricing.changed', resourceType: 'pricing' };
    expect(
      summaryOf({
        ...price,
        changes: [
          { field: 'x.perKm', label: 'Rhino price per km', before: 'GH₵ 16', after: 'GH₵ 17' },
        ],
      }),
    ).toBe('Changed Rhino price per km from GH₵ 16 to GH₵ 17');
    expect(
      summaryOf({
        ...price,
        changes: [
          { field: 'feePct', label: 'Our fee', before: '15%', after: '16%' },
          { field: 'x.base', label: 'Rhino base fare', before: 'GH₵ 220', after: 'GH₵ 230' },
        ],
      }),
    ).toBe('Changed 2 prices: our fee, Rhino base fare');
  });

  it('never puts a phone number or email in the line every viewer sees', () => {
    const phone = summaryOf({
      ...base,
      action: 'customer.unblocked',
      resourceName: '+233245550142',
    });
    expect(phone).toBe('Lifted the block on a customer');
    const email = summaryOf({
      ...base,
      action: 'staff.turned_off',
      resourceName: 'kofi@tonx.test',
    });
    expect(email).not.toContain('@');
    const settings = summaryOf({
      ...base,
      action: 'customer.settings_changed',
      changes: [{ field: 'phone', label: '0245550142', after: 'x', personal: true }],
    });
    expect(settings).toBe('Changed settings');
  });

  it('falls back to the action name for actions without their own words', () => {
    expect(summaryOf({ ...base, action: 'fee.locked_late' })).toBe('Fee locked late');
  });
});
