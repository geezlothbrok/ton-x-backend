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
  'customer.account_deleted': () => 'Deleted their customer account',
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
  // Truck types
  'truck_type.created': (e) => `Added the truck type ${nameOf(e)}`,
  'truck_type.changed': (e) =>
    `Changed the truck type ${nameOf(e)}${labels(e) ? `: ${labels(e)}` : ''}`,
  'truck_type.hidden': (e) => `Hid the truck type ${nameOf(e)} from the apps`,
  'truck_type.shown': (e) => `Showed the truck type ${nameOf(e)} in the apps`,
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
