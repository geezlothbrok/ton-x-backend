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
