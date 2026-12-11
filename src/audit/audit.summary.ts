import type { AuditChange } from './audit.service.js';

/** The parts of a record a summary is made from (D-035: the words are not stored). */
export interface SummaryInput {
  action: string;
  actorType: string;
  actorId: string | null;
  resourceType: string;
  resourceId: string;
  resourceName: string | null;
  reason: string | null;
  changes: AuditChange[];
  /** The staff member the record is about (e.g. who a complaint was given to). */
  staffId?: string | null;
}

const PHONE = /^\+?\d[\d\s]{6,}$/;

/** A resource's name for the summary line. Never a phone number or email: every viewer sees it. */
function nameOf(e: SummaryInput): string {
  const n = e.resourceName ?? '';
  if (n && !PHONE.test(n) && !n.includes('@')) return n;
  return e.resourceType === 'driver'
    ? 'a driver'
    : e.resourceType === 'customer'
      ? 'a customer'
      : 'someone';
}

const self = (e: SummaryInput) => e.actorId !== null && e.actorId === e.resourceId;
const after = (e: SummaryInput, label: string) =>
  e.changes.find((c) => c.label === label && !c.personal)?.after ?? undefined;
const labels = (e: SummaryInput) =>
  e.changes
    .filter((c) => !c.personal)
    .map((c) => c.label)
    .join(', ');

type Words = (e: SummaryInput) => string;

const WORDS: Record<string, Words> = {
  // Phone sign-in (customers and drivers)
  'auth.signed_in': (e) =>
    `Logged in to the ${e.actorType === 'driver' ? 'driver' : 'customer'} app`,
  'auth.signed_out': () => 'Logged out',
  'auth.code_wrong': () => 'Typed a wrong sign-in code',
  'auth.code_locked': () => 'Sign-in locked after too many wrong codes',
  'auth.refresh_reused': () => 'A used sign-in token came back; every session was ended',
  'auth.google_linked': () => 'Linked a Google account',
  'auth.google_in_use': () => 'Google log-in refused: that Google account belongs to someone else',
  // Staff sign-in and accounts
  'staff.signed_in': () => 'Logged in to the dashboard',
  'staff.signed_out': () => 'Logged out of the dashboard',
  'staff.sign_in_failed': () => 'Dashboard log-in failed',
  'staff.locked': () => 'Dashboard log-in locked after too many tries',
  'staff.invite_accepted': () => 'Accepted the invite and logged in',
  'staff.profile_changed': (e) =>
    self(e) ? 'Changed their name' : `Changed the name of ${nameOf(e)}`,
  'staff.password_reset_requested': () => 'Asked for a password reset link',
  'staff.password_reset': () => 'Set a new password from an emailed link',
  'staff.owner_created': (e) => `Created the owner account for ${nameOf(e)}`,
  'staff.invited': (e) => {
    const role = after(e, 'Starts as');
    return `Invited ${nameOf(e)}${role ? ` as ${role}` : ''}`;
  },
  'staff.invite_cancelled': (e) => `Cancelled the invite for ${nameOf(e)}`,
  'staff.access_changed': (e) => `Changed the access of ${nameOf(e)}`,
  'staff.turned_off': (e) => `Turned off ${nameOf(e)}`,
  'staff.turned_on': (e) => `Turned on ${nameOf(e)}`,
  'access.denied': (e) => `Was refused: ${e.reason ?? 'not allowed'}`,
  // Customers
  'customer.profile_changed': (e) =>
    self(e) ? 'Changed their profile' : `Changed the profile of ${nameOf(e)}`,
  'customer.settings_changed': (e) => `Changed settings${labels(e) ? `: ${labels(e)}` : ''}`,
  'customer.policies_accepted': (e) => `Agreed to ${labels(e) || 'the policies'}`,
  'customer.blocked': (e) => `Blocked ${nameOf(e)}`,
  'customer.unblocked': (e) => `Lifted the block on ${nameOf(e)}`,
  // Staff discounts (D-033): "Gave Ama Owusu GH₵ 20 off the next trip"
  'customer.discount_given': (e) => {
    const was = e.changes.find((c) => c.field === 'discounts');
    const label = after(e, 'Label');
    return `Gave ${nameOf(e)} money off the next trip${was ? ` (now ${was.after})` : ''}${label ? `: ${label}` : ''}`;
  },
  'customer.discount_removed': (e) => {
    const label = e.changes.find((c) => c.field === 'label')?.before;
    return `Removed a discount from ${nameOf(e)}${label ? `: ${label}` : ''}`;
  },
  'customer.account_deleted': () => 'Deleted their customer account',
  // Invite codes (CInvite): "Joined with an invite from Ama Owusu"
  'customer.joined_with_invite': (e) => `Joined with an invite from ${nameOf(e)}`,
  // Drivers
  'driver.profile_changed': (e) =>
    self(e) ? 'Changed their profile' : `Changed the profile of ${nameOf(e)}`,
  'driver.settings_changed': (e) => `Changed settings${labels(e) ? `: ${labels(e)}` : ''}`,
  'driver.document_sent': () => 'Sent a paper photo',
  'driver.registration_sent': () => 'Sent the registration for approval',
  'driver.registration_resent': () => 'Sent the fixed papers for checking',
  'driver.account_deleted': () => 'Deleted their driver account',
  'driver.papers_viewed': (e) => `Opened the papers of ${nameOf(e)}`,
  'driver.paper_checked': (e) => {
    const c = e.changes[0];
    return c
      ? `Marked the ${c.label} of ${nameOf(e)}: ${c.after ?? 'not checked'}`
      : `Checked a paper of ${nameOf(e)}`;
  },
  'driver.paper_renewed': (e) => {
    const c = e.changes[0];
    return c ? `Sent a new ${c.label.toLowerCase()} for checking` : 'Sent a renewed paper';
  },
  'driver.renewal_checked': (e) => {
    const c = e.changes[0];
    return c
      ? `Marked the new ${c.label.toLowerCase()} of ${nameOf(e)}: ${c.after ?? 'not checked'}`
      : `Checked a renewed paper of ${nameOf(e)}`;
  },
  'driver.approved': (e) => `Approved ${nameOf(e)}`,
  // "Blocked Kwame Mensah for 7 days" / "until reviewed" (ABlock)
  'driver.blocked': (e) => {
    const how = after(e, 'Status')?.replace(/^Blocked /, '');
    return `Blocked ${nameOf(e)}${how ? ` ${how}` : ''}`;
  },
  'driver.unblocked': (e) => `Lifted the block on ${nameOf(e)}`,
  // Prices: "Changed Rhino price per km from GH₵ 16 to GH₵ 17" (APricing's line)
  'pricing.changed': (e) => {
    const word = (c: AuditChange) =>
      c.field.includes('.') ? c.label : c.label.charAt(0).toLowerCase() + c.label.slice(1);
    const [c] = e.changes;
    if (e.changes.length === 1 && c) {
      return c.before === null
        ? `Set the ${word(c)} to ${c.after ?? ''}`
        : `Changed ${word(c)} from ${c.before} to ${c.after ?? ''}`;
    }
    return `Changed ${e.changes.length} prices: ${e.changes.map(word).join(', ')}`;
  },
  'driver.sent_back': (e) => `Sent the registration of ${nameOf(e)} back`,
  // Promo codes (APromos): "Started promo code TEMAPORT: 10% off containers"
  'promo.created': (e) => `Started promo code ${nameOf(e)}: ${after(e, 'Gives') ?? ''}`,
  'promo.stopped': (e) => `Stopped promo code ${nameOf(e)}`,
  // Bookings (the resource name is the trip number, "TX-20501")
  'booking.created': (e) => `Booked ${nameOf(e)}: ${after(e, 'Truck') ?? 'a truck'}`,
  'booking.cancelled': (e) => `Cancelled booking ${nameOf(e)}`,
  'booking.rescheduled': (e) =>
    `Changed the pickup time of ${nameOf(e)} to ${after(e, 'Pickup time') ?? ''}`,
  // Dispatch (D-051)
  'booking.accepted': (e) => `Accepted load ${nameOf(e)}`,
  'booking.assigned': (e) => `Gave ${nameOf(e)} to ${after(e, 'Driver') ?? 'a driver'}`,
  'booking.driver_changed': (e) =>
    `Changed the driver of ${nameOf(e)} to ${after(e, 'Driver') ?? 'another driver'}`,
  'booking.taken_ahead': (e) => `Took load ${nameOf(e)} ahead of the day`,
  'booking.given_back': (e) => `Gave load ${nameOf(e)} back`,
  'booking.driver_cancelled': (e) => `Cancelled load ${nameOf(e)} as the driver`,
  // The trip (D-053)
  'booking.completed': (e) => `Confirmed the cash for ${nameOf(e)}`,
  'booking.pin_unlocked': (e) => `Unlocked the loading PIN of ${nameOf(e)}`,
  'booking.proof_viewed': (e) => {
    const n = Number(after(e, 'Files') ?? 0);
    return `Opened the proof of delivery of ${nameOf(e)} (${n} ${n === 1 ? 'photo' : 'photos'})`;
  },
  // Staff trip tools and the tracking link (D-053 follow-ups; wording for approval)
  'booking.cancelled_by_staff': (e) =>
    `Cancelled ${nameOf(e)} for ${after(e, 'Cancelled for')?.toLowerCase() ?? 'the customer'}`,
  'booking.closed': (e) =>
    after(e, 'Trip') === 'Completed'
      ? `Closed ${nameOf(e)}: cash received`
      : `Closed ${nameOf(e)} as not paid`,
  'booking.tracking_link_made': (e) => `Made a tracking link for ${nameOf(e)}`,
  'booking.tracking_link_stopped': (e) => `Stopped the tracking link for ${nameOf(e)}`,
  // Money changes on a trip (ARefund, D-032): the first change is the kind and the amount.
  'booking.adjusted': (e) => {
    const c = e.changes[0];
    return c ? `${c.label} on ${nameOf(e)}: ${c.after ?? ''}` : `Changed money on ${nameOf(e)}`;
  },
  'booking.adjustment_requested': (e) => {
    const c = e.changes[0];
    return `Asked for ${c ? `${c.label.toLowerCase()} of ${c.after ?? ''}` : 'a money change'} on ${nameOf(e)}; waiting for a second admin`;
  },
  'booking.adjustment_approved': (e) => {
    const c = e.changes[0];
    const by = after(e, 'Asked by');
    return `Approved ${by ? `${by}'s ` : 'the '}${c ? `${c.label.toLowerCase()} of ${c.after ?? ''}` : 'money change'} on ${nameOf(e)}`;
  },
  'booking.adjustment_declined': (e) => {
    const c = e.changes[0];
    const by = after(e, 'Asked by');
    return `Declined ${by ? `${by}'s ` : 'the '}${c ? `${c.label.toLowerCase()} of ${c.after ?? ''}` : 'money change'} on ${nameOf(e)}`;
  },
  // Truck types
  'truck_type.created': (e) => `Added the truck type ${nameOf(e)}`,
  'truck_type.changed': (e) =>
    `Changed the truck type ${nameOf(e)}${labels(e) ? `: ${labels(e)}` : ''}`,
  'truck_type.hidden': (e) => `Hid the truck type ${nameOf(e)} from the apps`,
  'truck_type.shown': (e) => `Showed the truck type ${nameOf(e)} in the apps`,
  // Complaints and safety (D-060; the resource name is the complaint number, "1187")
  'complaint.submitted': (e) => `Sent complaint ${nameOf(e)}`,
  'complaint.assigned': (e) =>
    e.staffId && e.staffId === e.actorId
      ? `Took complaint ${nameOf(e)}`
      : `Gave complaint ${nameOf(e)} to ${after(e, 'Handled by') ?? 'someone'}`,
  'complaint.received': (e) => `Marked complaint ${nameOf(e)} received`,
  'complaint.under_review': (e) =>
    after(e, 'Step') === 'Send back to the team'
      ? `Sent complaint ${nameOf(e)} back to the team`
      : `Moved complaint ${nameOf(e)} to review`,
  'complaint.awaiting_info': (e) =>
    `Asked ${after(e, 'Asked') ?? 'the person'} for more information on complaint ${nameOf(e)}`,
  'complaint.escalated': (e) => `Escalated complaint ${nameOf(e)}`,
  'complaint.resolved': (e) => `Resolved complaint ${nameOf(e)}`,
  'complaint.rejected': (e) => `Rejected complaint ${nameOf(e)}`,
  'complaint.closed': (e) => `Closed complaint ${nameOf(e)}`,
  'complaint.reopened': (e) => `Reopened complaint ${nameOf(e)}`,
  'complaint.message_sent': (e) =>
    `Wrote to ${after(e, 'Wrote to') ?? 'the person'} on complaint ${nameOf(e)}`,
  'complaint.note_added': (e) => `Added a team note to complaint ${nameOf(e)}`,
  'complaint.level_changed': (e) =>
    `Marked complaint ${nameOf(e)} ${(after(e, 'Level') ?? 'normal').toLowerCase()}`,
  'complaint.evidence_viewed': (e) => {
    const n = Number(after(e, 'Files') ?? 0);
    return `Opened the evidence of complaint ${nameOf(e)} (${n} ${n === 1 ? 'file' : 'files'})`;
  },
  'complaint_category.added': (e) =>
    `Added the ${after(e, 'App') === 'Driver app' ? 'driver' : 'customer'} complaint category "${nameOf(e)}"`,
  'complaint_category.changed': (e) => `Changed the complaint category "${nameOf(e)}"`,
  'vehicle.flagged': (e) => {
    const ref = after(e, 'Complaint');
    return `Flagged truck ${nameOf(e)} for checking${ref ? ` (complaint ${ref})` : ''}`;
  },
  'vehicle.flag_cleared': (e) => `Cleared the flag on truck ${nameOf(e)}`,
  // Reviews: the resource name is "Ama's 2-star review of Kwame Mensah"
  'review.hidden': (e) => `Hid ${nameOf(e)}`,
  'review.kept': (e) => `Kept ${nameOf(e)}`,
  'review.shown': (e) => `Showed ${nameOf(e)}`,
  'review.reported': (e) => `Reported ${nameOf(e)}`,
  // Blocks between customers and drivers (D-018)
  'user_block.added': (e) => `Blocked ${nameOf(e)} in the app`,
  'user_block.lifted': (e) => `Unblocked ${nameOf(e)} in the app`,
  // Campaigns, occasions and birthdays (D-062)
  'campaign.created': (e) => `Wrote the campaign ${nameOf(e)}`,
  'campaign.changed': (e) =>
    `Changed the campaign ${nameOf(e)}${labels(e) ? `: ${labels(e)}` : ''}`,
  'campaign.submitted': (e) => `Sent the campaign ${nameOf(e)} for approval`,
  'campaign.scheduled': (e) => `Scheduled the campaign ${nameOf(e)}`,
  'campaign.approved': (e) => `Approved the campaign ${nameOf(e)}`,
  'campaign.sent_back': (e) => `Sent the campaign ${nameOf(e)} back to draft`,
  'campaign.launched': (e) => `The campaign ${nameOf(e)} started sending`,
  'campaign.paused': (e) => `Paused the campaign ${nameOf(e)}`,
  'campaign.resumed': (e) => `Resumed the campaign ${nameOf(e)}`,
  'campaign.cancelled': (e) => `Cancelled the campaign ${nameOf(e)}`,
  'campaign.finished': (e) => `The campaign ${nameOf(e)} finished`,
  'campaign.exported': (e) => `Downloaded the results of the campaign ${nameOf(e)}`,
  'occasion.created': (e) => `Added the occasion ${nameOf(e)}`,
  'occasion.changed': (e) =>
    `Changed the occasion ${nameOf(e)}${labels(e) ? `: ${labels(e)}` : ''}`,
  'occasion.day_confirmed': (e) => `Confirmed the day of ${nameOf(e)}`,
  'occasion.hidden': (e) => `Hid the occasion ${nameOf(e)}`,
  'occasion.shown': (e) => `Showed the occasion ${nameOf(e)} again`,
  'birthday.greeting_changed': (e) => `Changed the ${nameOf(e).toLowerCase()} greeting`,
  // Support chat (D-038; the resource id and name are the request number, "2001")
  'support.replied': (e) =>
    `Replied to ${after(e, 'Wrote to') ?? 'the person'} on support request ${nameOf(e)}`,
  'support.closed': (e) => `Closed support request ${nameOf(e)}`,
  'support.reopened': (e) => `Reopened support request ${nameOf(e)}`,
  'support.level_changed': (e) =>
    `Marked support request ${nameOf(e)} ${(after(e, 'Level') ?? 'normal').toLowerCase()}`,
  // Road rules, reports and settings (D-037; the resource name is the rule's title)
  'road_rule.added': (e) => `Added road rule "${nameOf(e)}"`,
  'road_rule.published': (e) =>
    `Published road rule "${nameOf(e)}"${after(e, 'Drivers confirm again') ? '; drivers must confirm it again' : ''}`,
  'report.downloaded': (e) => `Downloaded the report for ${e.resourceName ?? e.resourceId}`,
  'settings.changed': (e) => `Changed settings${labels(e) ? `: ${labels(e)}` : ''}`,
  // Reading the audit log (written by AuditReadService; the reason holds the search words)
  'audit.searched': (e) => `Searched the audit log: ${e.reason ?? ''}`.trim(),
  'audit.sensitive_viewed': (e) => `Viewed personal details in audit record ${e.resourceId}`,
  'audit.exported': (e) => `Exported the audit log: ${e.reason ?? ''}`.trim(),
};

/** "customer.blocked" → "Customer blocked": for actions without their own words yet. */
const fallback: Words = (e) => {
  const [area = '', verb = ''] = e.action.split('.');
  const text = `${area.replace(/_/g, ' ')} ${verb.replace(/_/g, ' ')}`.trim();
  return text.charAt(0).toUpperCase() + text.slice(1);
};

/** The plain-words line shown in the audit table and Team "Recent changes". */
export const summaryOf = (e: SummaryInput): string => (WORDS[e.action] ?? fallback)(e);
