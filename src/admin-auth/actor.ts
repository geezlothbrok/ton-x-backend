import { ROLE_LABEL } from '../access/permissions.js';
import type { AuditActor } from '../audit/audit.service.js';
import type { Staff } from '../generated/prisma/client.js';

/** A staff member as the actor of an audit record. */
export const staffActor = (s: Pick<Staff, 'id' | 'role' | 'fullName'>): AuditActor => ({
  type: 'admin',
  id: s.id,
  role: ROLE_LABEL[s.role],
  name: s.fullName,
});
