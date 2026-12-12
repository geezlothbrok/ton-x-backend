import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import PDFDocument from 'pdfkit';
import { ukDate } from '../common/dates.js';

/** What a receipt shows (totals only, D-078). Amounts in cedis. */
export interface ReceiptData {
  /** "TX-20533" */
  trip: string;
  status: 'paid' | 'cancelled';
  /** When the trip was booked. */
  bookedAt: Date;
  /** When the PDF is made. */
  issuedAt: Date;
  customer: string;
  driver: string;
  truck: { name: string; plate: string; image: string };
  places: { title: string; subtitle: string; lat: number; lng: number }[];
  /** The truck's track from loading to delivery, oldest first; empty draws straight lines. */
  path: { lat: number; lng: number }[];
  distanceKm: number;
  durationMin: number;
  goods: { kind: string; weight: string; helpers: number };
  total: number;
  waitingFee: number;
  discount: number;
  /** "Promo SAVE10", a staff discount's label, or "Discount". */
  discountLabel: string;
  /** D-096: a late cancel fee from an earlier trip, paid with this one. */
  lateFee: number;
  /** For a cancelled trip: the fee charged, 0 for none. */
  cancelFee: number;
}

// The design system's colours (packages/design-system/src/tokens/colors.ts).
const C = {
  navy: '#16212E',
  orange: '#FF8A00',
  orangeTint: '#FFF1DF',
  orangeText: '#9C4A00',
  muted: '#566273',
  divider: '#E1E6EB',
  surface: '#F3F5F8',
  white: '#FFFFFF',
  // The apps' map style (light land, faint streets).
  mapLand: '#EEF1F4',
  mapGrid: '#E2E7EC',
};

const ASSETS = fileURLToPath(new URL('../../assets/', import.meta.url));
const FONT = {
  regular: `${ASSETS}fonts/Inter-Regular.ttf`,
  medium: `${ASSETS}fonts/Inter-Medium.ttf`,
  semibold: `${ASSETS}fonts/Inter-SemiBold.ttf`,
  bold: `${ASSETS}fonts/Inter-Bold.ttf`,
};

/** The TON X logo for light backgrounds (design-system assets/logo), viewBox 50 205 413.4 102. */
const LOGO_NAVY =
  'M50 207H129V223.7H98.9V305H80V223.7H50ZM127.8 256A52.2 51 0 1 0 232.2 256A52.2 51 0 1 0 127.8 256ZM147 256A33 33.8 0 1 1 213 256A33 33.8 0 1 1 147 256ZM244 207H265.1L314 278.2V207H331.3V305H311L261.3 232.8V305H244Z';
const LOGO_ORANGE =
  'M367 207H390.6L414 239.2L437.5 207H460.1L425 253.9L463.4 305H439.7L413.5 269.3L387.8 305H364.7L402.8 254.4Z';

/** "GH₵ 1,302" / "GH₵ 229.80" */
export function cedis(n: number): string {
  const whole = Number.isInteger(n);
  return `GH₵ ${n.toLocaleString('en-GB', {
    minimumFractionDigits: whole ? 0 : 2,
    maximumFractionDigits: whole ? 0 : 2,
  })}`;
}

/** "11 Dec 2026, 8:25 PM" in Ghana time. */
export function when(d: Date): string {
  const date = ukDate(d, {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'Africa/Accra',
  });
  const time = d
    .toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'Africa/Accra' })
    .replace(' ', ' ');
  return `${date}, ${time}`;
}

/** "18 min" / "1 h 5 min" */
export function duration(min: number): string {
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  return m ? `${h} h ${m} min` : `${h} h`;
}

/** The receipt as a one-page A4 PDF, styled like the app's receipt (CReceipt). */
export function receiptPdf(r: ReceiptData): Promise<Buffer> {
  const doc = new PDFDocument({
    size: 'A4',
    margin: 0,
    info: {
      Title: `TON X receipt ${r.trip}`,
      Author: 'TON X',
      Subject: `Receipt for trip ${r.trip}`,
    },
  });
  const chunks: Buffer[] = [];
  doc.on('data', (c: Buffer) => chunks.push(c));
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });

  doc.registerFont('regular', FONT.regular);
  doc.registerFont('medium', FONT.medium);
  doc.registerFont('semibold', FONT.semibold);
  doc.registerFont('bold', FONT.bold);

  const W = doc.page.width; // 595.28
  const M = 48;
  const inner = W - M * 2;
  const cancelled = r.status === 'cancelled';

  // ── Header: orange strip, logo, "Receipt" and the trip number.
  doc.rect(0, 0, W, 6).fill(C.orange);
  doc.save();
  doc.translate(M, 44).scale(0.27).translate(-50, -205);
  doc.path(LOGO_NAVY).fill(C.navy);
  doc.path(LOGO_ORANGE).fill(C.orange);
  doc.restore();
  doc
    .font('bold')
    .fontSize(22)
    .fillColor(C.navy)
    .text('Receipt', M, 40, { width: inner, align: 'right' });
  doc
    .font('regular')
    .fontSize(10)
    .fillColor(C.muted)
    .text(`Trip ${r.trip}`, M, 68, { width: inner, align: 'right' });

  // ── Amount card (orange tint), with the truck.
  let y = 112;
  const cardH = 112;
  doc.roundedRect(M, y, inner, cardH, 14).fill(C.orangeTint);
  doc
    .font('medium')
    .fontSize(10)
    .fillColor(C.orangeText)
    .text(cancelled ? 'CANCELLED' : 'PAID IN CASH', M + 24, y + 22, { characterSpacing: 1 });
  doc
    .font('bold')
    .fontSize(34)
    .fillColor(C.navy)
    .text(
      cancelled ? (r.cancelFee ? cedis(r.cancelFee) : 'No charge') : cedis(r.total),
      M + 24,
      y + 38,
    );
  doc
    .font('regular')
    .fontSize(10)
    .fillColor(C.muted)
    .text(`Booked ${when(r.bookedAt)}`, M + 24, y + 82);
  const truckPng = `${ASSETS}trucks/${r.truck.image}.png`;
  if (existsSync(truckPng))
    doc.image(truckPng, M + inner - 24 - 150, y + 18, {
      fit: [150, 76],
      align: 'right',
      valign: 'center',
    });

  // ── Route: the trip on a small map on the left, the places on the right.
  y += cardH + 30;
  doc.font('semibold').fontSize(12).fillColor(C.navy).text('Route', M, y);
  y += 24;
  const rowH = 40;
  const n = r.places.length;
  const mapW = Math.round(inner * 0.48);
  const mapH = Math.max(150, n * rowH);
  drawTripMap(doc, r, M, y, mapW, mapH);
  const lx = M + mapW + 22;
  const lw = inner - mapW - 22;
  const ly = y + Math.max(0, (mapH - n * rowH) / 2) + 8;
  if (n > 1)
    doc
      .moveTo(lx + 6, ly + 8)
      .lineTo(lx + 6, ly + (n - 1) * rowH + 6)
      .lineWidth(1.5)
      .strokeColor(C.divider)
      .stroke();
  r.places.forEach((p, i) => {
    const py = ly + i * rowH;
    placeMark(doc, i, n, lx + 6, py + 7);
    doc
      .font('semibold')
      .fontSize(11)
      .fillColor(C.navy)
      .text(p.title, lx + 22, py, { width: lw - 22, lineBreak: false, ellipsis: true });
    doc
      .font('regular')
      .fontSize(9.5)
      .fillColor(C.muted)
      .text(p.subtitle, lx + 22, py + 15, { width: lw - 22, lineBreak: false, ellipsis: true });
  });
  y += mapH + 22;

  // ── Trip facts, two columns of label and value.
  const rule = (at: number) =>
    doc
      .moveTo(M, at)
      .lineTo(M + inner, at)
      .lineWidth(1)
      .strokeColor(C.divider)
      .stroke();
  rule(y);
  y += 18;
  doc.font('semibold').fontSize(12).fillColor(C.navy).text('Trip details', M, y);
  y += 26;
  const facts: [string, string][] = [
    ['Customer', r.customer],
    ['Driver', r.driver],
    ['Truck', `${r.truck.name}, ${r.truck.plate}`],
    ['Distance and time', `${r.distanceKm} km, ${duration(r.durationMin)}`],
    [
      'Load',
      `${r.goods.kind}, ${r.goods.weight}${r.goods.helpers ? `, ${r.goods.helpers} helper${r.goods.helpers === 1 ? '' : 's'}` : ''}`,
    ],
    ['Payment', 'Cash to the driver'],
  ];
  for (const [label, value] of facts) {
    doc.font('regular').fontSize(10.5).fillColor(C.muted).text(label, M, y, { width: 160 });
    doc
      .font('medium')
      .fontSize(10.5)
      .fillColor(C.navy)
      .text(value, M + 170, y, {
        width: inner - 170,
        align: 'right',
        lineBreak: false,
        ellipsis: true,
      });
    y += 22;
  }

  // ── Money: what changed the price, then the total on a soft panel.
  y += 8;
  rule(y);
  y += 16;
  const lines: [string, string][] = cancelled
    ? []
    : [
        ...(r.waitingFee ? [['Waiting time', cedis(r.waitingFee)] as [string, string]] : []),
        ...(r.discount ? [[r.discountLabel, `− ${cedis(r.discount)}`] as [string, string]] : []),
        ...(r.lateFee
          ? [['Late cancel fee, earlier trip', cedis(r.lateFee)] as [string, string]]
          : []),
      ];
  for (const [label, value] of lines) {
    doc.font('regular').fontSize(10.5).fillColor(C.muted).text(label, M, y);
    doc
      .font('medium')
      .fontSize(10.5)
      .fillColor(C.navy)
      .text(value, M, y, { width: inner, align: 'right' });
    y += 22;
  }
  doc.roundedRect(M, y, inner, 52, 10).fill(C.surface);
  doc
    .font('semibold')
    .fontSize(13)
    .fillColor(C.navy)
    .text(cancelled ? 'Cancel fee' : 'Paid in cash', M + 18, y + 18);
  doc
    .font('bold')
    .fontSize(16)
    .fillColor(C.navy)
    .text(
      cancelled ? (r.cancelFee ? cedis(r.cancelFee) : 'None') : cedis(r.total),
      M + 18,
      y + 16,
      { width: inner - 36, align: 'right' },
    );

  // ── Footer.
  const fy = doc.page.height - 96;
  doc
    .moveTo(M, fy)
    .lineTo(M + inner, fy)
    .lineWidth(1)
    .strokeColor(C.divider)
    .stroke();
  doc
    .font('semibold')
    .fontSize(11)
    .fillColor(C.navy)
    .text('Thank you for moving with TON X.', M, fy + 18);
  doc
    .font('regular')
    .fontSize(9)
    .fillColor(C.muted)
    .text(
      'A problem with this trip? Open the TON X app, go to the trip and tap Report a problem.',
      M,
      fy + 36,
      {
        width: inner,
      },
    );
  doc.text(`Receipt made ${when(r.issuedAt)} (Ghana time).`, M, fy + 50, { width: inner });
  doc.rect(0, doc.page.height - 6, W, 6).fill(C.orange);

  doc.end();
  return done;
}

/** The pickup's dot, a stop's ring, the drop-off's square (as in the apps' route summary). */
function placeMark(doc: PDFKit.PDFDocument, i: number, n: number, x: number, y: number) {
  if (i === n - 1)
    doc
      .rect(x - 5, y - 5, 10, 10)
      .lineWidth(2)
      .fillAndStroke(C.orange, C.white);
  else if (i === 0) doc.circle(x, y, 5.5).lineWidth(2).fillAndStroke(C.navy, C.white);
  else doc.circle(x, y, 4.5).lineWidth(1.5).fillAndStroke(C.white, C.navy);
}

/**
 * The trip only: the truck's track (or straight lines between the places when there is
 * none) drawn to fit a rounded panel in the map's colours, with the places marked. No map
 * tiles: nothing about the trip leaves the server to draw it.
 */
function drawTripMap(
  doc: PDFKit.PDFDocument,
  r: ReceiptData,
  x: number,
  y: number,
  w: number,
  h: number,
) {
  const marks = r.places.map((p) => ({ lat: p.lat, lng: p.lng }));
  const line = r.path.length > 1 ? r.path : marks;
  const all = [...line, ...marks];
  const lat0 = (Math.min(...all.map((p) => p.lat)) + Math.max(...all.map((p) => p.lat))) / 2;
  const k = Math.cos((lat0 * Math.PI) / 180);
  const px = (p: { lat: number; lng: number }) => p.lng * k;
  const py = (p: { lat: number; lng: number }) => -p.lat;
  const xs = all.map(px);
  const ys = all.map(py);
  // At least about 600 m across, so a short trip is not drawn huge.
  const minSpan = 0.0055;
  const spanX = Math.max(Math.max(...xs) - Math.min(...xs), minSpan);
  const spanY = Math.max(Math.max(...ys) - Math.min(...ys), minSpan);
  const pad = 22;
  const scale = Math.min((w - pad * 2) / spanX, (h - pad * 2) / spanY);
  const cx = (Math.min(...xs) + Math.max(...xs)) / 2;
  const cy = (Math.min(...ys) + Math.max(...ys)) / 2;
  const at = (p: { lat: number; lng: number }): [number, number] => [
    x + w / 2 + (px(p) - cx) * scale,
    y + h / 2 + (py(p) - cy) * scale,
  ];

  doc.save();
  doc.roundedRect(x, y, w, h, 12).clip();
  doc.rect(x, y, w, h).fill(C.mapLand);
  // A light street grid, so the panel reads as a map without claiming real streets.
  doc.lineWidth(0.6).strokeColor(C.mapGrid);
  for (let gx = x + 18; gx < x + w; gx += 26)
    doc
      .moveTo(gx, y)
      .lineTo(gx, y + h)
      .stroke();
  for (let gy = y + 14; gy < y + h; gy += 26)
    doc
      .moveTo(x, gy)
      .lineTo(x + w, gy)
      .stroke();

  const trace = () => {
    const [first, ...rest] = line.map(at);
    doc.moveTo(first[0], first[1]);
    for (const [lx, ly] of rest) doc.lineTo(lx, ly);
  };
  doc.lineJoin('round').lineCap('round');
  trace();
  doc.lineWidth(7).strokeColor(C.navy).stroke();
  trace();
  doc.lineWidth(4).strokeColor(C.orange).stroke();
  marks.forEach((m, i) => {
    const [mx, my] = at(m);
    placeMark(doc, i, marks.length, mx, my);
  });
  doc.restore();
  doc.roundedRect(x, y, w, h, 12).lineWidth(1).strokeColor(C.divider).stroke();
}
