import { z } from 'zod';
import { PERMISSIONS } from '../access/permissions.js';

export const staffMember = z.object({
  id: z.uuid(),
  fullName: z.string(),
  email: z.string(),
  role: z.enum(['owner', 'dispatcher', 'support', 'finance']),
  permissions: z.array(z.enum(PERMISSIONS)),
  status: z.enum(['active', 'invited', 'off']),
  lastSeenAt: z.iso.datetime().nullable(),
});
export const staffList = z.array(staffMember);
