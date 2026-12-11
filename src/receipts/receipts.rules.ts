/** Words for the receipt (the same as the apps show). */
export const GOODS_WORDS: Record<string, string> = {
  'spare-parts': 'Spare parts',
  furniture: 'Furniture',
  food: 'Food',
  building: 'Building materials',
  vehicle: 'Vehicle',
  container: 'Container',
};
export const WEIGHT_WORDS: Record<string, string> = {
  'under-1t': 'under 1 tonne',
  '1-5t': '1 to 5 tonnes',
  'over-5t': 'over 5 tonnes',
};

/** A receipt link works this long (seconds). */
export const RECEIPT_LINK_SECONDS = 300;

/** Trips that have a receipt: paid, or cancelled by the customer. */
export const RECEIPT_STATUSES = new Set(['paid', 'cancelled']);

export interface ReceiptClaim {
  /** The customer's user id. */
  u: string;
  /** "TX-20533" */
  t: string;
  /** Expiry, seconds since 1970. */
  e: number;
}

const b64 = (s: string) => Buffer.from(s).toString('base64url');

/** `<payload>.<signature>`: the payload is the claim, the signature an HMAC over it. */
export function receiptToken(claim: ReceiptClaim, sign: (payload: string) => string): string {
  const payload = b64(JSON.stringify(claim));
  return `${payload}.${sign(payload)}`;
}

/** The claim in a token, or null when it is malformed, forged or out of date. */
export function readReceiptToken(
  token: string,
  check: (payload: string, signature: string) => boolean,
  now: Date,
): ReceiptClaim | null {
  const m = /^([A-Za-z0-9_-]{10,300})\.([a-f0-9]{64})$/.exec(token);
  if (!m || !check(m[1], m[2])) return null;
  try {
    const c = JSON.parse(Buffer.from(m[1], 'base64url').toString()) as Partial<ReceiptClaim>;
    if (typeof c.u !== 'string' || typeof c.t !== 'string' || typeof c.e !== 'number') return null;
    if (c.e * 1000 < now.getTime()) return null;
    return { u: c.u, t: c.t, e: c.e };
  } catch {
    return null;
  }
}
