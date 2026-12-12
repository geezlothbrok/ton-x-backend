import type { AuditActor } from '../audit/audit.service.js';
import type { CustomerProfile, DriverProfile } from '../generated/prisma/client.js';

/** CustomerUser in the customer app. */
export interface CustomerUserView {
  id: string;
  phone: string;
  fullName?: string;
  email?: string;
  bookingFor?: 'personal' | 'business';
  businessName?: string;
}

/** DriverUser in the driver app. */
export interface DriverUserView {
  id: string;
  phone: string;
  fullName?: string;
  approval: DriverProfile['approval'];
  welcomed: boolean;
}

export function customerView(id: string, phone: string, p: CustomerProfile): CustomerUserView {
  return {
    id,
    phone,
    ...(p.fullName && { fullName: p.fullName }),
    ...(p.email && { email: p.email }),
    ...(p.bookingFor && { bookingFor: p.bookingFor }),
    ...(p.businessName && { businessName: p.businessName }),
  };
}

export function driverView(id: string, phone: string, p: DriverProfile): DriverUserView {
  return {
    id,
    phone,
    ...(p.fullName && { fullName: p.fullName }),
    approval: p.approval,
    welcomed: p.welcomedAt !== null,
  };
}

export const customerActor = (id: string, name?: string | null): AuditActor => ({
  type: 'customer',
  id,
  role: 'Customer',
  name: name ?? 'Customer',
});

/** The name an audit record keeps for a driver whose name was not known yet (photos sent before the form). */
export const UNNAMED_DRIVER = 'Driver';

export const driverActor = (id: string, name?: string | null): AuditActor => ({
  type: 'driver',
  id,
  role: 'Driver',
  name: name ?? UNNAMED_DRIVER,
});

/**
 * What a trip shows for its driver once they deleted the driver account (D-055 item 11).
 * The trip keeps the person's `users` row (like a deleted customer's) but not their profile,
 * so customers get no name, phone or photo. Staff see the name kept on the `users` row
 * (`staffDriverName`, D-081).
 */
export const FORMER_DRIVER = 'Former driver';

/** A booking's driver as read with it: the `users` row and, until deleted, its profile. */
export interface TripDriver {
  driver: { fullName: string | null } | null;
  /** Kept for staff when the driver account is deleted (D-081). */
  formerDriverName?: string | null;
}

/**
 * The driver's name on staff pages: their name, `fallback` when there is none, and after
 * they deleted the driver account the kept name, "Kwame Mensah (former driver)" (D-081).
 */
export function staffDriverName(driver: TripDriver | null | undefined, fallback = 'Driver') {
  if (driver && !driver.driver) return formerName(driver.formerDriverName);
  return driver?.driver?.fullName ?? fallback;
}

/** "Kwame Mensah (former driver)", or "Former driver" when no name was kept. */
export const formerName = (kept: string | null | undefined) =>
  kept ? `${kept} (former driver)` : FORMER_DRIVER;
