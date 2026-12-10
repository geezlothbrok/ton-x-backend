/**
 * One spreadsheet cell. Cells starting with = + - @ (or a tab or return) get an apostrophe
 * so spreadsheet programs do not run them as formulas; quotes, commas and line breaks are
 * quoted.
 */
export function csvCell(v: string | number | null | undefined): string {
  const s = v === null || v === undefined ? '' : String(v);
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return /[",\n\r]/.test(safe) || safe !== s ? `"${safe.replace(/"/g, '""')}"` : safe;
}

/** Rows to CSV text, with Windows line ends as spreadsheet programs expect. */
export const csvText = (rows: (string | number | null | undefined)[][]) =>
  rows.map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
