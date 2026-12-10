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
