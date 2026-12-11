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

export const driverActor = (id: string, name?: string | null): AuditActor => ({
  type: 'driver',
  id,
  role: 'Driver',
  name: name ?? 'Driver',
});

/**
 * What a trip shows for its driver once they deleted the driver account (D-055 item 11).
 * The trip keeps the person's `users` row (like a deleted customer's) but not their profile,
 * so no name, phone or photo is left to show.
 */
export const FORMER_DRIVER = 'Former driver';

/** A booking's driver as read with it: the `users` row and, until deleted, its profile. */
export interface TripDriver {
  driver: { fullName: string | null } | null;
}

/**
 * The name a trip shows for its driver: their name, `fallback` when there is no driver (or
 * no name yet), or "Former driver" once the driver account is deleted.
 */
export function tripDriverName(driver: TripDriver | null | undefined, fallback = 'Driver') {
  if (driver && !driver.driver) return FORMER_DRIVER;
  return driver?.driver?.fullName ?? fallback;
}
