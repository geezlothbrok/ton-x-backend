import { describe, expect, it } from 'vitest';
import { summaryOf } from '../audit/audit.summary.js';
import {
  complaintUpdate,
  driverLinkOf,
  driverLinkParamsOf,
  pushStyleOf,
  TOPIC_OF,
} from '../notifications/notification.rules.js';
import {
  ANSWERED_NOTE,
  infoRequestOf,
  isOpenStatus,
  monthOf,
  phoneEvents,
  phoneMessages,
  photosText,
  reportReasonLabel,
  reviewDecisionAllowed,
  reviewName,
  statusAction,
  stepsFor,
  titleOf,
  toCheck,
  tripLabelOf,
  type StoredEvent,
} from './complaints.rules.js';

const HANDLE = ['complaints.view', 'complaints.handle'];
const OWNER = [...HANDLE, 'complaints.escalated'];
const to = (steps: ReturnType<typeof stepsFor>) => steps.map((s) => `${s.to}:${s.note}`);

describe('complaint steps (D-018)', () => {
  it('offers nothing to staff who may only look', () => {
    expect(stepsFor('received', ['complaints.view'])).toEqual([]);
  });

  it('follows Submitted → Received → Under review ↔ Awaiting info → Escalated → Resolved / Rejected → Closed', () => {
    expect(to(stepsFor('submitted', HANDLE))).toEqual(['received:none']);
    expect(to(stepsFor('received', HANDLE))).toEqual([
      'under_review:none',
      'awaiting_info:to_person',
      'escalated:team',
      'resolved:to_person',
      'rejected:to_person',
    ]);
    expect(to(stepsFor('under_review', HANDLE))).toEqual([
      'awaiting_info:to_person',
      'escalated:team',
      'resolved:to_person',
      'rejected:to_person',
    ]);
    expect(stepsFor('awaiting_info', HANDLE).map((s) => s.label)).toEqual([
      'Back to review',
      'Escalate',
      'Resolve',
      'Reject',
    ]);
    expect(to(stepsFor('resolved', HANDLE))).toEqual(['closed:none', 'under_review:team']);
    expect(to(stepsFor('rejected', HANDLE))).toEqual(['closed:none', 'under_review:team']);
    expect(stepsFor('closed', OWNER)).toEqual([]);
  });

  it('leaves escalated complaints to staff with complaints.escalated', () => {
    expect(stepsFor('escalated', HANDLE)).toEqual([]);
    expect(stepsFor('escalated', OWNER).map((s) => s.label)).toEqual([
      'Resolve',
      'Reject',
      'Send back to the team',
    ]);
  });

  it('names reopening on its own in the audit log', () => {
    const [, reopen] = stepsFor('resolved', HANDLE);
    expect(statusAction(reopen)).toBe('complaint.reopened');
    expect(statusAction(stepsFor('submitted', HANDLE)[0])).toBe('complaint.received');
    expect(isOpenStatus('escalated')).toBe(true);
    expect(isOpenStatus('rejected')).toBe(false);
  });

  it('makes a list title from the first line', () => {
    expect(titleOf('One crate is missing. I sent 12 and received 11.')).toBe(
      'One crate is missing',
    );
    expect(titleOf('A'.repeat(50))).toBe(`${'A'.repeat(39)}…`);
    expect(titleOf('Line one\nline two')).toBe('Line one');
  });
});

describe('what the person who complained sees', () => {
  const at = (m: number) => new Date(Date.UTC(2026, 11, 8, 9, m));
  const events: StoredEvent[] = [
    { status: 'submitted', at: at(0), note: null, toPerson: false },
    { status: 'received', at: at(1), note: 'Team only', toPerson: false },
    { status: 'awaiting_info', at: at(2), note: 'Please send a photo', toPerson: true },
  ];

  it('shows notes written for them, never team notes', () => {
    expect(phoneEvents(events)).toEqual([
      { status: 'submitted', at: at(0).toISOString() },
      { status: 'received', at: at(1).toISOString() },
      { status: 'awaiting_info', at: at(2).toISOString(), note: 'Please send a photo' },
    ]);
  });

  it('shows what support asked for only while it waits for them', () => {
    expect(infoRequestOf('awaiting_info', events)).toBe('Please send a photo');
    expect(infoRequestOf('under_review', events)).toBeUndefined();
  });

  it('shows support’s messages to them and their own, not those to the other side', () => {
    const list = phoneMessages([
      { id: 'a', sender: 'staff', audience: 'person', text: 'Hello', at: at(3), photoCount: 0 },
      { id: 'b', sender: 'staff', audience: 'about', text: 'Your side?', at: at(4), photoCount: 0 },
      { id: 'c', sender: 'about', audience: null, text: 'I will check', at: at(5), photoCount: 0 },
      { id: 'd', sender: 'person', audience: null, text: photosText(2), at: at(6), photoCount: 2 },
      { id: 'e', sender: 'staff', audience: 'both', text: 'Thanks both', at: at(7), photoCount: 0 },
    ]);
    expect(list).toEqual([
      { id: 'a', from: 'support', text: 'Hello', at: at(3).toISOString() },
      { id: 'd', from: 'me', text: 'Sent 2 photos', at: at(6).toISOString(), photoCount: 2 },
      { id: 'e', from: 'support', text: 'Thanks both', at: at(7).toISOString() },
    ]);
    expect(photosText(1)).toBe('Sent a photo');
    expect(ANSWERED_NOTE).toMatch(/Thank you/);
  });

  it('labels the trip like the app does', () => {
    expect(tripLabelOf('Abossey Okai', 'Tema', at(0))).toBe('Abossey Okai to Tema, 8 Dec');
    expect(monthOf(at(0))).toBe('December');
  });
});

describe('review moderation (D-018)', () => {
  it('checks held reviews and reported ones', () => {
    expect(toCheck('held', 0)).toBe(true);
    expect(toCheck('published', 1)).toBe(true);
    expect(toCheck('published', 0)).toBe(false);
    expect(toCheck('hidden', 3)).toBe(false);
  });

  it('allows only decisions that change something', () => {
    expect(reviewDecisionAllowed('show', 'held', 0)).toBe(true);
    expect(reviewDecisionAllowed('show', 'published', 2)).toBe(false);
    expect(reviewDecisionAllowed('keep', 'published', 1)).toBe(true);
    expect(reviewDecisionAllowed('keep', 'published', 0)).toBe(false);
    expect(reviewDecisionAllowed('hide', 'published', 0)).toBe(true);
    expect(reviewDecisionAllowed('hide', 'hidden', 0)).toBe(false);
  });

  it('names reviews and report reasons in words', () => {
    expect(reviewName('Ama Owusu', 2, 'Kwame Mensah')).toBe("Ama's 2-star review of Kwame Mensah");
    expect(reportReasonLabel('false')).toBe('Not true');
    expect(reportReasonLabel('Something odd')).toBe('Something odd');
  });
});

describe('complaint notifications and audit words', () => {
  it('always reaches people, and opens the request in the app it came from', () => {
    expect(TOPIC_OF.complaint_update).toBe('essential');
    expect(pushStyleOf('complaint_update', { sound: true, vibration: true })).toEqual({
      sound: 'general_notification.wav',
      channelId: 'messages',
      timeSensitive: false,
    });
    const base = { complaintId: 'c1', reference: '1187', text: 'We are checking.' };
    expect(complaintUpdate({ ...base, to: 'customer', theirs: true })).toMatchObject({
      kind: 'complaint_update',
      title: 'Update on your request 1187',
      link: { pathname: '/help/requests/[id]', params: { id: 'c1' } },
    });
    const driver = complaintUpdate({ ...base, to: 'driver', theirs: true });
    expect(driver.link).toEqual({ pathname: '/support/complaints/[id]', params: { id: 'c1' } });
    expect(driverLinkOf(driver.link)).toBe('/support/complaints/[id]');
    expect(driverLinkParamsOf(driver.link)).toEqual({ id: 'c1' });
    expect(driverLinkParamsOf({ pathname: '/fees' })).toBeUndefined();
    expect(driverLinkParamsOf({ pathname: '/elsewhere', params: { id: 'c1' } })).toBeUndefined();
    // Someone a complaint is about cannot open it: the message has no link.
    expect(complaintUpdate({ ...base, to: 'driver', theirs: false }).link).toBeNull();
    expect(complaintUpdate({ ...base, to: 'customer', theirs: false })).toMatchObject({
      title: 'A message from TON X support',
      link: null,
    });
  });

  it('writes the dashboard’s lines', () => {
    const e = {
      action: 'complaint.assigned',
      actorType: 'admin',
      actorId: 's1',
      resourceType: 'complaint',
      resourceId: 'c1',
      resourceName: '1187',
      reason: null,
      changes: [{ field: 'assignee', label: 'Handled by', before: 'Nobody', after: 'Esi Nyarko' }],
    };
    expect(summaryOf({ ...e, staffId: 's1' })).toBe('Took complaint 1187');
    expect(summaryOf({ ...e, staffId: 's2' })).toBe('Gave complaint 1187 to Esi Nyarko');
    expect(
      summaryOf({
        ...e,
        action: 'complaint.evidence_viewed',
        changes: [{ field: 'files', label: 'Files', after: '3' }],
      }),
    ).toBe('Opened the evidence of complaint 1187 (3 files)');
    expect(
      summaryOf({
        ...e,
        action: 'complaint.under_review',
        changes: [{ field: 'step', label: 'Step', after: 'Send back to the team' }],
      }),
    ).toBe('Sent complaint 1187 back to the team');
    expect(
      summaryOf({
        ...e,
        action: 'review.hidden',
        resourceType: 'review',
        resourceName: "Ama's 1-star review of Kwame Mensah",
        changes: [],
      }),
    ).toBe("Hid Ama's 1-star review of Kwame Mensah");
  });
});
