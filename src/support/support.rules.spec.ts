import { describe, expect, it } from 'vitest';
import { summaryOf, type SummaryInput } from '../audit/audit.summary.js';
import {
  driverLinkOf,
  pushStyleOf,
  supportReply,
  TOPIC_OF,
} from '../notifications/notification.rules.js';
import {
  ABOUT_MAX,
  aboutOf,
  afterPersonMessage,
  GREETING,
  maskedPhone,
  phoneChat,
  replyError,
  requestKey,
  statusChange,
  tripSearch,
} from './support.rules.js';

describe('support statuses (D-038)', () => {
  it('a message from the person makes the request Open, and reopens a closed one', () => {
    expect(afterPersonMessage(null)).toEqual({ status: 'open', fresh: true });
    expect(afterPersonMessage('open')).toEqual({ status: 'open', fresh: false });
    expect(afterPersonMessage('waiting')).toEqual({ status: 'open', fresh: false });
    expect(afterPersonMessage('closed')).toEqual({ status: 'open', fresh: true });
  });

  it('staff cannot reply to a closed request', () => {
    expect(replyError('open')).toBeNull();
    expect(replyError('waiting')).toBeNull();
    expect(replyError('closed')).toBe('CLOSED');
  });

  it('closing and reopening say ALREADY when there is nothing to change', () => {
    expect(statusChange('open', 'closed')).toEqual({ status: 'closed' });
    expect(statusChange('waiting', 'closed')).toEqual({ status: 'closed' });
    expect(statusChange('closed', 'open')).toEqual({ status: 'open' });
    expect(statusChange('closed', 'closed')).toEqual({ error: 'ALREADY' });
    expect(statusChange('open', 'open')).toEqual({ error: 'ALREADY' });
    expect(statusChange('waiting', 'open')).toEqual({ error: 'ALREADY' });
  });
});

describe('support words and numbers', () => {
  it('keeps the start of the first message on one line', () => {
    expect(aboutOf('  Two MoMo\nmessages   came. ')).toBe('Two MoMo messages came.');
    const long = aboutOf('a'.repeat(500));
    expect(long).toHaveLength(ABOUT_MAX);
    expect(long.endsWith('…')).toBe(true);
  });

  it('masks the phone as the dashboard does', () => {
    expect(maskedPhone('+233245550199')).toBe('024 *** 0199');
    expect(maskedPhone(null)).toBe('***');
    expect(maskedPhone('+44123')).toBe('***');
  });

  it('finds a request by id or by its number', () => {
    expect(requestKey('2001')).toEqual({ reference: 2001 });
    expect(requestKey('sup-2001')).toEqual({ reference: 2001 });
    expect(requestKey('019b0000-0000-7000-8000-000000000001')).toEqual({
      id: '019b0000-0000-7000-8000-000000000001',
    });
    expect(requestKey('abc')).toBeNull();
    expect(tripSearch('tx20501')).toBe(20501);
    expect(tripSearch('TX-20501')).toBe(20501);
    expect(tripSearch('Ama')).toBeNull();
  });

  it('the app chat starts with the greeting, then the messages as "me" and "support"', () => {
    const at = new Date('2026-12-11T09:00:00Z');
    const chat = phoneChat(
      [
        { id: 'a', sender: 'person', text: 'Hello', at },
        { id: 'b', sender: 'staff', text: 'Hi Ama', at: new Date('2026-12-11T09:05:00Z') },
      ],
      at,
    );
    expect(chat).toEqual([
      { id: 'welcome', from: 'support', text: GREETING, at: '2026-12-11T09:00:00.000Z' },
      { id: 'a', from: 'me', text: 'Hello', at: '2026-12-11T09:00:00.000Z' },
      { id: 'b', from: 'support', text: 'Hi Ama', at: '2026-12-11T09:05:00.000Z' },
    ]);
    expect(phoneChat([], null, at)).toHaveLength(1);
  });
});

describe('support notifications and audit', () => {
  it('a reply always reaches the person and opens the chat in their app', () => {
    expect(TOPIC_OF.support_reply).toBe('essential');
    expect(pushStyleOf('support_reply', { sound: true, vibration: true })).toEqual({
      sound: 'general_notification.wav',
      channelId: 'messages',
      timeSensitive: false,
    });
    expect(supportReply({ text: 'Open Trips, then Receipt.', to: 'customer' })).toEqual({
      kind: 'support_reply',
      title: 'TON X support replied',
      body: 'Open Trips, then Receipt.',
      icon: 'bell',
      link: { pathname: '/help/chat' },
    });
    const driver = supportReply({ text: 'x'.repeat(300), to: 'driver' });
    expect(driver.body).toHaveLength(140);
    expect(driverLinkOf(driver.link)).toBe('/support/chat');
  });

  const record = (action: string, changes: SummaryInput['changes'] = []): SummaryInput => ({
    action,
    actorType: 'admin',
    actorId: 'staff-1',
    resourceType: 'support-request',
    resourceId: '2001',
    resourceName: '2001',
    reason: null,
    changes,
  });

  it('describes staff actions in plain words', () => {
    expect(
      summaryOf(
        record('support.replied', [
          { field: 'to', label: 'Wrote to', before: null, after: 'Kofi Boateng' },
        ]),
      ),
    ).toBe('Replied to Kofi Boateng on support request 2001');
    expect(summaryOf(record('support.closed'))).toBe('Closed support request 2001');
    expect(summaryOf(record('support.reopened'))).toBe('Reopened support request 2001');
    expect(
      summaryOf(
        record('support.level_changed', [
          { field: 'urgent', label: 'Level', before: 'Normal', after: 'Urgent' },
        ]),
      ),
    ).toBe('Marked support request 2001 urgent');
  });
});
