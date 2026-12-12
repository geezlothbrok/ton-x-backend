import { randomUUID } from 'node:crypto';
import { Global, Injectable, Module } from '@nestjs/common';
import type { ClientInfo } from '../common/client-info.js';
import { PrismaService } from '../database/prisma.service.js';
import type {
  ActorType,
  AuditCategory,
  AuditOutcome,
  AuditSource,
  Prisma,
} from '../generated/prisma/client.js';
import { auditWriteFailures } from '../metrics/metrics.js';

export interface AuditActor {
  type: ActorType;
  id?: string | null;
  /** Role at the time: "Owner", "Customer", "Driver", or the job name. */
  role: string;
  name: string;
}

export interface AuditChange {
  field: string;
  label: string;
  before?: string | null;
  after?: string | null;
  /** Personal value (phone, typed email…): hidden from viewers without audit.view_sensitive. */
  personal?: boolean;
}

export interface AuditInput {
  actor: AuditActor;
  /** Standard name, e.g. "auth.signed_in". */
  action: string;
  category: AuditCategory;
  resource: { type: string; id: string; name?: string };
  outcome: AuditOutcome;
  source: AuditSource;
  reason?: string;
  changes?: AuditChange[];
  security?: boolean;
  client?: ClientInfo;
  correlationId?: string;
  related?: {
    bookingId?: string;
    tripId?: string;
    customerId?: string;
    driverId?: string;
    vehicleId?: string;
    staffId?: string;
  };
}

type Db = Pick<Prisma.TransactionClient, 'auditEvent'>;

/**
 * Writes audit records (Spec §22, D-035). Pass the transaction client so the record is
 * saved with the change it describes. The database sets the time and the hash chain.
 */
@Injectable()
export class AuditService {
  constructor(private readonly prisma: PrismaService) {}

  async write(input: AuditInput, db: Db = this.prisma): Promise<void> {
    try {
      await this.create(input, db);
    } catch (e) {
      auditWriteFailures.inc();
      throw e;
    }
  }

  private async create(input: AuditInput, db: Db) {
    await db.auditEvent.create({
      data: {
        id: randomUUID(),
        actorType: input.actor.type,
        actorId: input.actor.id ?? null,
        actorRole: input.actor.role,
        actorName: input.actor.name,
        action: input.action,
        category: input.category,
        resourceType: input.resource.type,
        resourceId: input.resource.id,
        resourceName: input.resource.name ?? null,
        outcome: input.outcome,
        reason: input.reason ?? null,
        changes: (input.changes ?? []) as unknown as Prisma.InputJsonValue,
        security: input.security ?? false,
        source: input.source,
        requestId: input.client?.requestId ?? null,
        correlationId: input.correlationId ?? input.client?.requestId ?? null,
        ip: input.client?.ip ?? null,
        device: input.client?.device ?? null,
        ...input.related,
      },
    });
  }
}

@Global()
@Module({ providers: [AuditService], exports: [AuditService] })
export class AuditModule {}
