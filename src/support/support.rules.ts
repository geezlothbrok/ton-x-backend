/**
 * Support chat rules (D-038), kept apart from the database so they can be tested alone. The
 * admin dashboard's development mock (supportMock.ts) follows the same rules; the server is
 * the one that decides.
 */

export const SUPPORT_STATUSES = ['open', 'waiting', 'closed'] as const;
export type SupportStatusName = (typeof SUPPORT_STATUSES)[number];

/** The longest message, from the person or from staff (the apps' and dashboard's boxes). */
export const TEXT_MAX = 1000;
/** How much of the first message the desk's "About" column keeps. */
export const ABOUT_MAX = 200;
/** The newest messages the app's chat shows. */
export const CHAT_LIMIT = 200;
/** A trip that ended this long before the person wrote is still shown to staff as context. */
export const RECENT_TRIP_MS = 24 * 3_600_000;

/**
 * The first bubble in the app's chat, before anything was written and above the history.
 * Not stored: it is not a message from anyone in particular. Wording for approval.
 */
export const GREETING = 'Hello, this is TON X support. How can we help you today?';
export const GREETING_ID = 'welcome';

/** Same names as the dashboard (for audit records). */
export const STATUS_LABEL: Record<SupportStatusName, string> = {
  open: 'Open',
  waiting: 'Waiting for reply',
  closed: 'Closed',
};

/** "About": the start of the message on one line, cut at ABOUT_MAX with "…". */
export function aboutOf(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > ABOUT_MAX ? `${line.slice(0, ABOUT_MAX - 1).trimEnd()}…` : line;
}

/**
 * What a message from the person does: the request becomes Open (the person wrote last).
 * A closed one is reopened, and its "About" starts again from this message.
 */
export function afterPersonMessage(status: SupportStatusName | null) {
  return { status: 'open' as const, fresh: status === null || status === 'closed' };
}

/** Staff may reply unless someone closed the request (reopen it first). */
export const replyError = (status: SupportStatusName) => (status === 'closed' ? 'CLOSED' : null);

/** A staff reply moves the request to Waiting for reply. */
export const AFTER_REPLY: SupportStatusName = 'waiting';

/**
 * "Close request" / "Reopen request". Answers the new status, or `ALREADY` when the request
 * is already closed (or already not closed). Reopening makes it Open.
 */
export function statusChange(
  current: SupportStatusName,
  to: 'open' | 'closed',
): { status: SupportStatusName } | { error: 'ALREADY' } {
  if ((to === 'closed') === (current === 'closed')) return { error: 'ALREADY' };
  return { status: to };
}

/** "+233245550199" → "024 *** 0199", as the dashboard shows it; "***" when unknown. */
export function maskedPhone(e164: string | null | undefined): string {
  const d = (e164 ?? '').replace(/\D/g, '').replace(/^233/, '');
  return d.length === 9 ? `0${d.slice(0, 2)} *** ${d.slice(5)}` : '***';
}

/** A request is looked up by its id or by the number people quote ("2001"). */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export function requestKey(idOrRef: string): { id: string } | { reference: number } | null {
  if (UUID.test(idOrRef)) return { id: idOrRef };
  const m = /^(?:sup-)?(\d{1,9})$/.exec(idOrRef);
  return m ? { reference: Number(m[1]) } : null;
}

/** A trip number typed in the desk's search ("TX-20501", "tx20501"). */
export const tripSearch = (q: string) => {
  const m = /^TX-?(\d{1,9})$/i.exec(q.trim());
  return m ? Number(m[1]) : null;
};

export interface StoredMessage {
  id: string;
  sender: 'person' | 'staff';
  text: string;
  at: Date;
}

/** The app's chat: the greeting first, then the messages oldest first. */
export function phoneChat(messages: StoredMessage[], startedAt: Date | null, now = new Date()) {
  const at = (startedAt ?? messages[0]?.at ?? now).toISOString();
  return [
    { id: GREETING_ID, from: 'support' as const, text: GREETING, at },
    ...messages.map((m) => phoneMessage(m)),
  ];
}

export const phoneMessage = (m: StoredMessage) => ({
  id: m.id,
  from: m.sender === 'staff' ? ('support' as const) : ('me' as const),
  text: m.text,
  at: m.at.toISOString(),
});
