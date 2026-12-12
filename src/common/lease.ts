/**
 * Leases for the sending outboxes (D-116). A worker that claims a row owns it until the lease
 * ends; then another worker may take it again. A send starts only while at least
 * `START_WITHIN_S` of the lease is left (longer than the slowest send: two text gateways at
 * 10 s each, a few phones at 10 s each, or SMTP), so a row is never sent by two workers.
 * Results are written only while the row still carries this worker's lease end.
 */
export const LEASE_S = 120;
export const START_WITHIN_S = 45;

/** When a lease taken now ends (milliseconds, as the timestamptz(3) columns keep it). */
export const leaseEnd = (now = Date.now()) => new Date(now + LEASE_S * 1000);

/** Too little of the lease is left to start a send; give the row back instead. */
export const tooLateToStart = (lease: Date, now = Date.now()) =>
  lease.getTime() - now < START_WITHIN_S * 1000;
