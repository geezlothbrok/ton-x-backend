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

  it('describes staff discounts and money changes on trips (D-032, D-033)', () => {
    expect(
      summaryOf({
        ...base,
        action: 'customer.discount_given',
        changes: [
          { field: 'discounts', label: 'Off next trip', before: 'GH₵ 20', after: 'GH₵ 50' },
          { field: 'label', label: 'Label', before: null, after: 'Sorry for the late truck' },
        ],
      }),
    ).toBe('Gave Ama Owusu money off the next trip (now GH₵ 50): Sorry for the late truck');
    expect(
      summaryOf({
        ...base,
        action: 'customer.discount_removed',
        changes: [{ field: 'label', label: 'Label', before: 'Welcome discount', after: null }],
      }),
    ).toBe('Removed a discount from Ama Owusu: Welcome discount');
    const trip = { ...base, resourceType: 'booking', resourceName: 'TX-20501' };
    const fee = { field: 'lower_fee', label: 'Lower driver fee', before: null, after: 'GH₵ 600' };
    expect(summaryOf({ ...trip, action: 'booking.adjusted', changes: [fee] })).toBe(
      'Lower driver fee on TX-20501: GH₵ 600',
    );
    expect(summaryOf({ ...trip, action: 'booking.adjustment_requested', changes: [fee] })).toBe(
      'Asked for lower driver fee of GH₵ 600 on TX-20501; waiting for a second admin',
    );
    const asker = { field: 'requestedBy', label: 'Asked by', before: null, after: 'Kojo Appiah' };
    expect(
      summaryOf({ ...trip, action: 'booking.adjustment_approved', changes: [fee, asker] }),
    ).toBe("Approved Kojo Appiah's lower driver fee of GH₵ 600 on TX-20501");
    expect(
      summaryOf({ ...trip, action: 'booking.adjustment_declined', changes: [fee, asker] }),
    ).toBe("Declined Kojo Appiah's lower driver fee of GH₵ 600 on TX-20501");
  });

  it('describes road rules, report downloads and settings (D-037)', () => {
    const rule = {
      ...base,
      resourceType: 'road-rule',
      resourceId: 'speed',
      resourceName: 'Speed limits',
    };
    expect(summaryOf({ ...rule, action: 'road_rule.added' })).toBe(
      'Added road rule "Speed limits"',
    );
    expect(
      summaryOf({
        ...rule,
        action: 'road_rule.published',
        changes: [{ field: 'confirm', label: 'Drivers confirm again', after: 'Yes' }],
      }),
    ).toBe('Published road rule "Speed limits"; drivers must confirm it again');
    expect(summaryOf({ ...rule, action: 'road_rule.published' })).toBe(
      'Published road rule "Speed limits"',
    );
    expect(
      summaryOf({
        ...base,
        action: 'report.downloaded',
        resourceType: 'report',
        resourceId: 'week',
        resourceName: 'the last 7 days',
      }),
    ).toBe('Downloaded the report for the last 7 days');
    expect(
      summaryOf({
        ...base,
        action: 'settings.changed',
        resourceType: 'settings',
        resourceId: 'settings',
        resourceName: 'Settings',
        changes: [
          {
            field: 'maxDiscount',
            label: 'Most discount on one trip',
            before: 'GH₵ 500',
            after: 'GH₵ 300',
          },
          { field: 'regions.northern', label: 'Northern region', before: 'On', after: 'Off' },
        ],
      }),
    ).toBe('Changed settings: Most discount on one trip, Northern region');
  });

  it('describes joining with an invite code', () => {
    const joined = { ...base, action: 'customer.joined_with_invite', actorType: 'customer' };
    expect(summaryOf(joined)).toBe('Joined with an invite from Ama Owusu');
    expect(summaryOf({ ...joined, resourceName: null })).toBe(
      'Joined with an invite from a customer',
    );
  });

  it('describes Google sign-in records without the Google email', () => {
    const google = {
      ...base,
      actorType: 'customer',
      resourceType: 'user_identity',
      resourceName: 'Google account',
      changes: [
        { field: 'email', label: 'Google email', after: 'ama@example.com', personal: true },
      ],
    };
    expect(summaryOf({ ...google, action: 'auth.google_linked' })).toBe('Linked a Google account');
    expect(summaryOf({ ...google, action: 'auth.google_in_use' })).toBe(
      'Google log-in refused: that Google account belongs to someone else',
    );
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
