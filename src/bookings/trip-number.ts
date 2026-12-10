import { apiError } from '../common/api-error.js';

/** "TX-20501" ↔ 20501. */
export const tripNumber = (n: number) => `TX-${n}`;

export const numberOf = (id: string) => {
  const m = /^TX-(\d{1,9})$/.exec(id);
  if (!m) throw apiError(404, 'NOT_FOUND');
  return Number(m[1]);
};
