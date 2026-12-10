import { Injectable } from '@nestjs/common';
import { apiError } from '../common/api-error.js';
import type { PaperKind } from '../generated/prisma/client.js';
import { PrismaService } from '../database/prisma.service.js';
import { fromPaperKind, isoDay, PAPER_INFO, paperState } from './papers.js';

const TITLES = {
  'ghana-card': 'Ghana Card',
  licence: 'Driver licence',
  roadworthy: 'Roadworthy',
  insurance: 'Insurance',
  registration: 'Registration',
} as const;
type ShownPaper = keyof typeof TITLES;

/** The driver's own papers and trucks (DAccount "My documents", "My trucks"; D-026). */
@Injectable()
export class DriverPapersService {
  constructor(private readonly prisma: PrismaService) {}

  async papers(userId: string) {
    const profile = await this.prisma.driverProfile.findUnique({
      where: { userId },
      include: {
        papers: true,
        // The latest renewal of each paper decides what My documents shows (D-047).
        renewals: { orderBy: { sentAt: 'desc' }, take: 30 },
      },
    });
    if (!profile) throw apiError(401, 'NOT_SIGNED_IN');
    const approved = profile.approval === 'approved';
    const renewalOf = (paper: PaperKind) => {
      const r = profile.renewals.find((x) => x.paper === paper);
      if (!r || r.status === 'accepted') return undefined;
      return {
        state: r.status === 'waiting' ? ('checking' as const) : ('fix' as const),
        endsOn: isoDay(r.endsOn)!,
        sentAt: r.sentAt.toISOString(),
        ...(r.status === 'redo' && { message: r.message ?? '' }),
      };
    };
    return profile.papers
      .map((p) => ({ ...p, name: fromPaperKind(p.paper) }))
      .filter((p): p is typeof p & { name: ShownPaper } => p.name in TITLES)
      .map((p) => {
        const state = paperState(p.endsOn);
        const renewal = approved ? renewalOf(p.paper) : undefined;
        return {
          id: p.name,
          title: TITLES[p.name],
          endsOn: PAPER_INFO[p.name].dated ? isoDay(p.endsOn) : null,
          status: !approved
            ? ('checking' as const)
            : state === 'ended'
              ? ('expired' as const)
              : state === 'ends_soon'
                ? ('renew' as const)
                : ('valid' as const),
          ...(renewal && { renewal }),
        };
      })
      .sort((a, b) => (a.endsOn ?? '9999').localeCompare(b.endsOn ?? '9999'));
  }

  async trucks(userId: string) {
    const profile = await this.prisma.driverProfile.findUnique({
      where: { userId },
      include: { vehicle: { include: { truckType: true } } },
    });
    if (!profile) throw apiError(401, 'NOT_SIGNED_IN');
    const v = profile.vehicle;
    if (!v) return [];
    return [
      {
        id: v.id,
        name: v.truckType.name,
        image: v.truckType.art,
        plate: v.plate,
        status: profile.approval === 'approved' ? ('in_use' as const) : ('checking' as const),
      },
    ];
  }
}
