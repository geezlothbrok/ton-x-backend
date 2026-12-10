import { daysUntil, paperOfFile, paperState, PAPER_INFO, PAPERS, FILE_KINDS } from './papers.js';

const now = new Date('2026-12-10T23:30:00Z');
const day = (s: string) => new Date(`${s}T00:00:00Z`);

describe('papers', () => {
  it('puts every photo in exactly one paper', () => {
    const parts = PAPERS.flatMap((p) => PAPER_INFO[p].parts);
    expect([...parts].sort()).toEqual([...FILE_KINDS].sort());
    expect(paperOfFile('truck-side')).toBe('registration');
    expect(paperOfFile('ghana-card-back')).toBe('ghana-card');
  });

  it('counts days in Ghana time', () => {
    expect(daysUntil(day('2026-12-10'), now)).toBe(0);
    expect(daysUntil(day('2026-12-11'), now)).toBe(1);
    expect(daysUntil(day('2026-12-09'), now)).toBe(-1);
  });

  it('says a paper ends soon from 12 days before its end, and ended after it', () => {
    expect(paperState(null, now)).toBe('valid');
    expect(paperState(day('2026-12-23'), now)).toBe('valid');
    expect(paperState(day('2026-12-22'), now)).toBe('ends_soon');
    expect(paperState(day('2026-12-10'), now)).toBe('ends_soon');
    expect(paperState(day('2026-12-09'), now)).toBe('ended');
  });
});
