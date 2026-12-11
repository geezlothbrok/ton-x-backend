/**
 * Campaign rules (Spec §24, D-062) that need no database: which campaigns need a second
 * person's approval, which status changes are allowed, who counts as wanting marketing,
 * birthdays, and the region a pickup is in.
 */

export type CampaignStatus =
  'draft' | 'awaiting_approval' | 'scheduled' | 'sending' | 'paused' | 'done' | 'cancelled';

export type CampaignAudience =
  | 'all_customers'
  | 'all_drivers'
  | 'drivers_online'
  | 'selected_customers'
  | 'selected_drivers'
  | 'customers_with_trips'
  | 'customers_lapsed';

export type Channel = 'app' | 'sms' | 'both';

/** Which app an audience is in. */
export const appOf = (a: CampaignAudience): 'customer' | 'driver' =>
  a === 'all_drivers' || a === 'drivers_online' || a === 'selected_drivers' ? 'driver' : 'customer';

/**
 * The opens a campaign reports (D-075): people who tapped its app alert, as the apps tell
 * the server. A text-only campaign has no app alert and a text cannot report being read,
 * so it has no figure (null) rather than a guess.
 */
export const openedFigure = (channel: Channel, tapped: number): number | null =>
  channel === 'sms' ? null : tapped;

/** Over this many people, a campaign needs a second person's approval (for approval: D-062). */
export const LARGE_AUDIENCE = 1_000;
/** A discount this big or bigger needs approval: 30% off, or GH₵ 100 off. */
export const BIG_PERCENT = 30;
export const BIG_CEDIS = 100;

export type ApprovalReason = 'everyone' | 'large' | 'big_discount';

export const APPROVAL_WORDS: Record<ApprovalReason, string> = {
  everyone: 'Goes to every customer or every driver',
  large: `Goes to more than ${LARGE_AUDIENCE.toLocaleString('en-GB')} people`,
  big_discount: `Gives ${BIG_PERCENT}% or GH₵ ${BIG_CEDIS} off or more`,
};

/** Why a campaign needs a second person's approval before it can be scheduled (empty: it does not). */
export function approvalReasons(c: {
  audience: CampaignAudience;
  eligible: number;
  promo?: { kind: 'cedis' | 'percent'; amount: number } | null;
}): ApprovalReason[] {
  const out: ApprovalReason[] = [];
  if (c.audience === 'all_customers' || c.audience === 'all_drivers') out.push('everyone');
  if (c.eligible > LARGE_AUDIENCE) out.push('large');
  if (
    c.promo &&
    (c.promo.kind === 'percent' ? c.promo.amount >= BIG_PERCENT : c.promo.amount >= BIG_CEDIS)
  )
    out.push('big_discount');
  return out;
}

export type CampaignAction =
  'edit' | 'submit' | 'approve' | 'reject' | 'schedule' | 'pause' | 'resume' | 'cancel';

/** The statuses each action may start from. */
const FROM: Record<CampaignAction, readonly CampaignStatus[]> = {
  edit: ['draft'],
  // Asks for approval (or schedules straight away when none is needed).
  submit: ['draft'],
  approve: ['awaiting_approval'],
  // Back to draft with the reason.
  reject: ['awaiting_approval'],
  schedule: ['draft'],
  pause: ['scheduled', 'sending'],
  resume: ['paused'],
  cancel: ['draft', 'awaiting_approval', 'scheduled', 'sending', 'paused'],
};

export const canDo = (action: CampaignAction, status: CampaignStatus) =>
  FROM[action].includes(status);

/** Longest a campaign may run. */
export const MAX_RUN_DAYS = 90;

/** What is wrong with a campaign's time window, if anything. */
export function windowProblem(startsAt: Date, endsAt: Date | null, now = new Date()) {
  if (endsAt && endsAt <= startsAt) return 'ENDS_BEFORE_START';
  if (endsAt && endsAt.getTime() - startsAt.getTime() > MAX_RUN_DAYS * 86_400_000)
    return 'TOO_LONG';
  if (endsAt && endsAt <= now) return 'ALREADY_ENDED';
  return null;
}

export interface CustomerSwitches {
  offers: boolean;
  textMessages: boolean;
}
export interface DriverSwitches {
  promotions: boolean;
}

/**
 * Whether a person wants marketing on this channel. Campaigns are marketing, so only people
 * who turned "Offers" (customers) or "Promotions" (drivers) on get them; a text also needs
 * "Text messages" on. Operational news goes through Messages, not campaigns.
 */
export function wantsMarketing(
  app: 'customer' | 'driver',
  sw: CustomerSwitches | DriverSwitches,
  channel: Channel,
) {
  if (app === 'driver') return (sw as DriverSwitches).promotions;
  const c = sw as CustomerSwitches;
  return c.offers && (channel === 'app' || c.textMessages);
}

const isLeap = (y: number) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;

/**
 * Whether today (`YYYY-MM-DD`, Ghana time) is the person's birthday. Someone born on
 * 29 February is greeted on 28 February in other years.
 */
export function isBirthday(dob: string, today: string) {
  const [, m, d] = dob.split('-').map(Number);
  const [y, tm, td] = today.split('-').map(Number);
  if (!y || !m || !d) return false;
  if (m === 2 && d === 29 && !isLeap(y)) return tm === 2 && td === 28;
  return tm === m && td === d;
}

/** Ghana's 16 regions and their capitals (approximate centres). */
export const REGION_CAPITALS: { region: string; lat: number; lng: number }[] = [
  { region: 'Greater Accra', lat: 5.6037, lng: -0.187 },
  { region: 'Ashanti', lat: 6.6885, lng: -1.6244 },
  { region: 'Central', lat: 5.1053, lng: -1.2466 },
  { region: 'Eastern', lat: 6.0941, lng: -0.2591 },
  { region: 'Western', lat: 4.934, lng: -1.7137 },
  { region: 'Western North', lat: 6.2069, lng: -2.4894 },
  { region: 'Volta', lat: 6.6008, lng: 0.4713 },
  { region: 'Oti', lat: 8.0667, lng: 0.1833 },
  { region: 'Bono', lat: 7.3349, lng: -2.3123 },
  { region: 'Bono East', lat: 7.5862, lng: -1.9381 },
  { region: 'Ahafo', lat: 6.8036, lng: -2.5172 },
  { region: 'Northern', lat: 9.4008, lng: -0.8393 },
  { region: 'Savannah', lat: 9.0833, lng: -1.8167 },
  { region: 'North East', lat: 10.5275, lng: -0.3675 },
  { region: 'Upper East', lat: 10.7856, lng: -0.8514 },
  { region: 'Upper West', lat: 10.0601, lng: -2.5099 },
];

export const REGIONS = REGION_CAPITALS.map((r) => r.region);

/**
 * The region a point is in, taken as the nearest regional capital. This is a rough guess
 * near region borders (D-062); a boundary lookup can replace it later without changing callers.
 */
export function regionOf(lat: number, lng: number): string {
  let best = REGION_CAPITALS[0];
  let bestD = Infinity;
  const cos = Math.cos((lat * Math.PI) / 180);
  for (const c of REGION_CAPITALS) {
    const d = (c.lat - lat) ** 2 + ((c.lng - lng) * cos) ** 2;
    if (d < bestD) {
      bestD = d;
      best = c;
    }
  }
  return best.region;
}
