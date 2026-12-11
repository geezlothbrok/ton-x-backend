import { Injectable } from '@nestjs/common';
import { PrismaService } from '../database/prisma.service.js';
import type { Prisma } from '../generated/prisma/client.js';
import {
  CARGO_OF,
  MIN_KG_OF,
  verdictsByType,
  whyNot,
  type Candidate,
  type GoodsKindName,
  type Journey,
  type TypeVerdict,
  type WeightName,
} from './journey.js';

type Db = PrismaService | Prisma.TransactionClient;

/** Papers a driver cannot drive without once they end. */
const DATED_PAPERS = ['licence', 'roadworthy', 'insurance'] as const;

/** A journey from what the customer chose (goods may be unknown on an early quote). */
export function journeyOf(
  distanceKm: number,
  durationMin: number,
  goods?: { kind: GoodsKindName; weight: WeightName },
): Journey {
  return {
    distanceKm,
    durationMin,
    ...(goods && { cargo: CARGO_OF[goods.kind], minLoadKg: MIN_KG_OF[goods.weight] }),
  };
}

/**
 * Journey eligibility on the server (Spec §18 D, D-050). Used for quotes, and again
 * when a booking is made, so an old search can never create a booking no truck can do.
 *
 * Not yet: whether a driver is online and free (dispatch, step 3), regions (needs the
 * maps provider's region data), and inspections.
 */
@Injectable()
export class EligibilityService {
  constructor(private readonly prisma: PrismaService) {}

  /** One verdict per truck type. */
  async forTypes(
    typeIds: string[],
    journey: Journey,
    db: Db = this.prisma,
  ): Promise<Record<string, TypeVerdict>> {
    if (typeIds.length === 0) return {};
    return verdictsByType(typeIds, await this.candidates(typeIds, db), journey);
  }

  /** Every truck of a type with why it cannot take the journey (null = it can). */
  /**
   * Why each truck of the type can or cannot take the journey. With `vehicleIds`, only
   * those trucks are loaded (dispatch asks about the nearby few, not the whole fleet, D-061).
   */
  async explain(typeId: string, journey: Journey, db: Db = this.prisma, vehicleIds?: string[]) {
    const list = await this.candidates([typeId], db, vehicleIds);
    return list.map((c) => ({
      vehicleId: c.vehicleId,
      reason: whyNot(c, journey),
    }));
  }

  /** One truck against many journeys: the truck is loaded once (D-061). */
  async vehicleAgainst(
    typeId: string,
    vehicleId: string,
    journeys: Journey[],
    db: Db = this.prisma,
  ) {
    const [c] = await this.candidates([typeId], db, [vehicleId]);
    return journeys.map((j) => (c ? whyNot(c, j) : ('driver_inactive' as const)));
  }

  private async candidates(typeIds: string[], db: Db, vehicleIds?: string[]): Promise<Candidate[]> {
    const now = new Date();
    const today = new Date(now.toISOString().slice(0, 10));
    const vehicles = await db.vehicle.findMany({
      where: {
        truckTypeId: { in: typeIds },
        driver: { isNot: null },
        ...(vehicleIds ? { id: { in: vehicleIds } } : {}),
      },
      select: {
        id: true,
        truckTypeId: true,
        retiredAt: true,
        capabilitiesVerifiedAt: true,
        maxDistanceKm: true,
        maxLoadKg: true,
        cargoTypes: true,
        driver: {
          select: {
            approval: true,
            longTrips: true,
            journeys: { select: { maxDistanceKm: true, maxHours: true, journeyTypes: true } },
            papers: {
              where: { paper: { in: [...DATED_PAPERS] }, endsOn: { lt: today } },
              select: { paper: true },
            },
            user: {
              select: {
                deletedAt: true,
                blocks: {
                  where: {
                    scope: 'driver',
                    liftedAt: null,
                    OR: [{ until: null }, { until: { gt: now } }],
                  },
                  select: { id: true },
                },
              },
            },
          },
        },
      },
    });
    return vehicles.flatMap((v) => {
      const d = v.driver;
      if (!d) return [];
      return [
        {
          vehicleId: v.id,
          truckTypeId: v.truckTypeId,
          driverActive:
            d.approval === 'approved' && !d.user.deletedAt && d.user.blocks.length === 0,
          papersEnded: d.papers.length > 0,
          retired: v.retiredAt !== null,
          verified: v.capabilitiesVerifiedAt !== null,
          truckMaxKm: v.maxDistanceKm,
          maxLoadKg: v.maxLoadKg,
          cargoTypes: v.cargoTypes,
          driverMaxKm: d.journeys?.maxDistanceKm ?? null,
          driverMaxHours: d.journeys?.maxHours ?? null,
          journeyTypes: d.journeys?.journeyTypes ?? [],
          longTrips: d.longTrips,
        },
      ];
    });
  }
}
