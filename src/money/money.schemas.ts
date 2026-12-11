import { z } from 'zod';

const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const cedis = z.number().describe('Ghana cedis, at most 2 decimals');

// ——— Driver ———

export const earningsView = z.object({
  days: z
    .array(z.object({ date: ymd, keep: cedis }))
    .describe('The last 7 days, oldest first; the last one is today'),
  trips: z.number().int(),
  hoursOnline: z
    .number()
    .nullable()
    .describe('Hours online in the 7 days, one decimal (D-089); counted from when recording began'),
  cashCollected: cedis,
  fees: cedis.describe('Our fee less promo discounts, the 7 days together'),
  keep: cedis.describe('What the driver kept after fees, the 7 days together'),
  score: z.object({
    rating: z.number().nullable().describe('Average stars from customers; null before the first'),
    completedPct: z
      .number()
      .int()
      .nullable()
      .describe('Trips completed out of trips accepted; null before the first'),
  }),
});

const share = z.number().int().min(0).max(100);

/** DScore. Null figures have nothing to count yet; the app shows a dash. */
export const scoreView = z.object({
  rating: z
    .number()
    .nullable()
    .describe('Average stars from customers, as on Earnings; hidden reviews left out (D-060)'),
  ratedTrips: z.number().int().describe('Trips customers rated (the stars counted)'),
  acceptedPct: share
    .nullable()
    .describe('Offers accepted out of accepted, declined and expired, last 30 days'),
  completedPct: share
    .nullable()
    .describe('Completed out of completed and cancelled by the driver, as on Earnings'),
  onTimePct: share
    .nullable()
    .describe('Trips booked for a time where the driver arrived by that time'),
  liked: z
    .array(z.object({ label: z.string(), count: z.number().int() }))
    .describe('The praise chips customers picked most, at most 3'),
  priorityAbove: z
    .number()
    .nullable()
    .describe('Rating that gets loads first; null: dispatch does not use the rating (D-051)'),
});

export const feesDueView = z.object({
  amount: cedis.describe('What is owed now, after any credit (0 when nothing is due)'),
  dueOn: ymd.describe('The day the oldest unpaid fees are due'),
  overdue: z.boolean().describe('Past the due date: going online is refused until paid'),
  reference: z
    .string()
    .describe('"TXD-0311", put on the MoMo payment; empty before the first trip'),
  days: z.array(z.object({ date: ymd, trips: z.number().int(), amount: cedis })),
  payTo: z.object({
    momoNumber: z.string().nullable(),
    momoName: z.string().nullable(),
    office: z.string().nullable(),
  }),
  reported: z
    .object({ transactionId: z.string(), amount: cedis, at: z.string() })
    .optional()
    .describe('A payment the driver reported, waiting for staff to confirm'),
  notFound: z
    .object({ transactionId: z.string(), reason: z.string(), at: z.string() })
    .optional()
    .describe('Staff could not find the last reported payment (D-090); gone once sent again'),
});

export const reportFeesBody = z.object({
  transactionId: z
    .string()
    .max(64)
    .describe('From the MoMo text: 6 to 20 letters and numbers (checked by the server)'),
  amount: z.number().positive().max(1_000_000),
});
export type ReportFeesBody = z.infer<typeof reportFeesBody>;

// ——— Admin: cash payments ———

export const PAYMENT_STATUSES = ['both', 'driver_only', 'not_paid', 'checked'] as const;
export const PAYMENT_FILTERS = ['all', 'confirmed', 'driver_only', 'not_paid'] as const;

export const paymentsFilter = z.object({
  day: ymd.default(() => new Date().toISOString().slice(0, 10)),
  status: z.enum(PAYMENT_FILTERS).default('all'),
  q: z.string().trim().max(80).default(''),
});
export const paymentsQuery = paymentsFilter.extend({
  limit: z.coerce.number().int().min(1).max(500).default(100),
});
export type PaymentsFilter = z.infer<typeof paymentsFilter>;
export type PaymentsQuery = z.infer<typeof paymentsQuery>;

export const paymentView = z.object({
  tripId: z.string(),
  driverId: z.string(),
  driver: z.string(),
  cash: cedis,
  fee: cedis.describe('Our fee the driver owes for this trip (less any promo)'),
  at: z.string().describe('When the driver confirmed the cash, or delivered when not paid'),
  status: z.enum(PAYMENT_STATUSES),
  checked: z.object({ by: z.string(), how: z.string() }).optional(),
});

export const paymentListView = z.object({
  rows: z.array(paymentView),
  total: z.number().int(),
  summary: z
    .object({
      cash: cedis,
      trips: z.number().int(),
      fee: cedis,
      feePct: z.number(),
      notConfirmed: z.number().int(),
      notPaid: z.number().int(),
    })
    .describe('The whole day, whatever the search'),
});

export const markPaidBody = z.object({
  how: z
    .string()
    .max(200)
    .describe('How staff checked, e.g. "Called the customer"; kept in the audit log'),
});
export type MarkPaidBody = z.infer<typeof markPaidBody>;

// ——— Admin: driver fees ———

export const FEE_STATUSES = ['to_check', 'owing', 'late', 'received'] as const;

export const feesQuery = z.object({
  status: z.enum(['all', ...FEE_STATUSES]).default('all'),
  q: z.string().trim().max(80).default(''),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});
export type FeesQuery = z.infer<typeof feesQuery>;

export const feeView = z.object({
  id: z.string().describe('"TXD-0311"'),
  driverId: z.string(),
  driver: z.string(),
  amount: cedis,
  paidBy: z
    .discriminatedUnion('kind', [
      z.object({ kind: z.literal('momo'), momoId: z.string() }),
      z.object({ kind: z.literal('cash') }),
    ])
    .optional()
    .describe('MoMo when the driver reported it; cash when staff received it without one'),
  dueOn: ymd,
  status: z.enum(FEE_STATUSES),
  remindedAt: z.string().optional(),
  received: z.object({ at: z.string(), by: z.string() }).optional(),
  notFound: z
    .object({ momoId: z.string(), reason: z.string(), at: z.string() })
    .optional()
    .describe('A reported payment staff could not find (D-090)'),
});
export const notReceivedBody = z.object({ reason: z.string().max(300) });

export const feeListView = z.object({
  rows: z.array(feeView),
  total: z.number().int(),
  summary: z.object({
    owed: cedis,
    owedDrivers: z.number().int(),
    receivedThisWeek: cedis,
    late: cedis,
    lateDrivers: z.number().int(),
    toCheck: z.number().int(),
  }),
});

export const remindLateView = z.object({
  reminded: z.number().int(),
  alreadyToday: z.number().int(),
});
