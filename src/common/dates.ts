/**
 * British date words ("Mon 14 Dec", "30 Sep 2027"). Newer date data writes September as
 * "Sept" in en-GB; TON X uses three letters for every month, so it is put back to "Sep".
 * Only the fields asked for are written (as `toLocaleString` does).
 */
export const ukDate = (d: Date, o: Intl.DateTimeFormatOptions): string =>
  d.toLocaleString('en-GB', o).replace(/\bSept\b/g, 'Sep');
