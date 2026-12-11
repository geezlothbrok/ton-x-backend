import type { DateRule } from './occasion-dates.js';

export type OccasionCategory =
  | 'national_holiday'
  | 'religious'
  | 'traditional_festival'
  | 'international'
  | 'marketing'
  | 'tonx_event';

export interface CatalogueOccasion {
  /** Stable key, so the seed can run again without making copies. */
  key: string;
  name: string;
  category: OccasionCategory;
  /** A statutory public holiday in Ghana (Public Holidays Act, as amended). Festivals never are. */
  publicHoliday: boolean;
  rule: DateRule;
  /** Who keeps it and where; empty for the whole country. */
  community?: string;
  region?: string;
  /** Where the date rule comes from, for staff to check. */
  source: string;
}

const LAW = 'Public Holidays Act, 2001 (Act 601), as amended';
const COUNCIL = 'Announced each year by the traditional council; usual months from public sources';
const MOON =
  'Islamic calendar: the day follows the moon sighting (Office of the National Chief Imam)';

const fixed = (month: number, day: number): DateRule => ({ kind: 'fixed', month, day });
const months = (month: number, endMonth = month): DateRule => ({ kind: 'months', month, endMonth });
const usualWeekday = (month: number, weekday: number, nth: number): DateRule => ({
  kind: 'nth_weekday',
  month,
  weekday,
  nth,
  usual: true,
});

/**
 * The first occasions calendar (Spec §24 B, D-062). Staff can edit every entry and add
 * more; this list is a starting catalogue, not the whole of Ghana's cultural calendar.
 * Festival dates are only "usual" windows and must be confirmed each year before a campaign
 * is scheduled on them.
 */
export const OCCASION_CATALOGUE: CatalogueOccasion[] = [
  // ——— National occasions and public holidays ———
  {
    key: 'new_year',
    name: "New Year's Day",
    category: 'national_holiday',
    publicHoliday: true,
    rule: fixed(1, 1),
    source: LAW,
  },
  {
    key: 'constitution_day',
    name: 'Constitution Day',
    category: 'national_holiday',
    publicHoliday: true,
    rule: fixed(1, 7),
    source: LAW,
  },
  {
    key: 'independence_day',
    name: 'Independence Day',
    category: 'national_holiday',
    publicHoliday: true,
    rule: fixed(3, 6),
    source: LAW,
  },
  {
    key: 'good_friday',
    name: 'Good Friday',
    category: 'national_holiday',
    publicHoliday: true,
    rule: { kind: 'easter', offsetDays: -2 },
    source: `${LAW}; Western Easter`,
  },
  {
    key: 'easter_monday',
    name: 'Easter Monday',
    category: 'national_holiday',
    publicHoliday: true,
    rule: { kind: 'easter', offsetDays: 1 },
    source: `${LAW}; Western Easter`,
  },
  {
    key: 'may_day',
    name: 'May Day',
    category: 'national_holiday',
    publicHoliday: true,
    rule: fixed(5, 1),
    source: LAW,
  },
  {
    key: 'founders_day',
    name: "Founders' Day",
    category: 'national_holiday',
    publicHoliday: true,
    rule: fixed(8, 4),
    source: LAW,
  },
  {
    key: 'nkrumah_memorial_day',
    name: 'Kwame Nkrumah Memorial Day',
    category: 'national_holiday',
    publicHoliday: true,
    rule: fixed(9, 21),
    source: LAW,
  },
  {
    key: 'farmers_day',
    name: "Farmers' Day",
    category: 'national_holiday',
    publicHoliday: true,
    rule: { kind: 'nth_weekday', month: 12, weekday: 5, nth: 1 },
    source: `${LAW}; first Friday of December`,
  },
  {
    key: 'christmas_day',
    name: 'Christmas Day',
    category: 'national_holiday',
    publicHoliday: true,
    rule: fixed(12, 25),
    source: LAW,
  },
  {
    key: 'boxing_day',
    name: 'Boxing Day',
    category: 'national_holiday',
    publicHoliday: true,
    rule: fixed(12, 26),
    source: LAW,
  },

  // ——— Religious occasions ———
  {
    key: 'ramadan',
    name: 'Ramadan',
    category: 'religious',
    publicHoliday: false,
    rule: { kind: 'islamic', islamicMonth: 9, day: 1, lengthDays: 30 },
    source: MOON,
  },
  {
    key: 'eid_al_fitr',
    name: 'Eid al-Fitr',
    category: 'religious',
    publicHoliday: true,
    rule: { kind: 'islamic', islamicMonth: 10, day: 1 },
    source: `${LAW}; ${MOON}`,
  },
  {
    key: 'eid_al_adha',
    name: 'Eid al-Adha',
    category: 'religious',
    publicHoliday: true,
    rule: { kind: 'islamic', islamicMonth: 12, day: 10 },
    source: `${LAW}; ${MOON}`,
  },
  {
    key: 'easter',
    name: 'Easter',
    category: 'religious',
    publicHoliday: false,
    rule: { kind: 'easter', offsetDays: 0 },
    source: 'Western Easter Sunday',
  },
  {
    key: 'christmas',
    name: 'Christmas',
    category: 'religious',
    publicHoliday: false,
    rule: { kind: 'fixed', month: 12, day: 24, lengthDays: 3 },
    source: 'Christmas Eve to Boxing Day',
  },

  // ——— Ghanaian traditional festivals (usual windows; confirm each year) ———
  {
    key: 'aboakyer',
    name: 'Aboakyer Festival',
    category: 'traditional_festival',
    publicHoliday: false,
    rule: usualWeekday(5, 6, 1),
    community: 'Effutu',
    region: 'Central',
    source: `${COUNCIL}; usually the first Saturday of May, Winneba`,
  },
  {
    key: 'homowo',
    name: 'Homowo Festival',
    category: 'traditional_festival',
    publicHoliday: false,
    rule: months(8, 9),
    community: 'Ga communities',
    region: 'Greater Accra',
    source: COUNCIL,
  },
  {
    key: 'dipo',
    name: 'Dipo Festival',
    category: 'traditional_festival',
    publicHoliday: false,
    rule: months(4, 5),
    community: 'Krobo communities',
    region: 'Eastern',
    source: COUNCIL,
  },
  {
    key: 'ohum',
    name: 'Ohum Festival',
    category: 'traditional_festival',
    publicHoliday: false,
    rule: months(7, 10),
    community: 'Akyem communities',
    region: 'Eastern',
    source: COUNCIL,
  },
  {
    key: 'bakatue',
    name: 'Bakatue Festival',
    category: 'traditional_festival',
    publicHoliday: false,
    rule: usualWeekday(7, 2, 1),
    community: 'Elmina',
    region: 'Central',
    source: `${COUNCIL}; usually the first Tuesday of July`,
  },
  {
    key: 'asafotufiam',
    name: 'Asafotufiam Festival',
    category: 'traditional_festival',
    publicHoliday: false,
    rule: months(8),
    community: 'Ada',
    region: 'Greater Accra',
    source: COUNCIL,
  },
  {
    key: 'damba',
    name: 'Damba Festival',
    category: 'traditional_festival',
    publicHoliday: false,
    rule: { kind: 'islamic', islamicMonth: 3, day: 12, lengthDays: 3 },
    community: 'Dagomba, Gonja, Mamprusi and others',
    region: 'Northern',
    source: `${COUNCIL}; held in the Islamic month of Rabi' al-Awwal`,
  },
  {
    key: 'fetu_afahye',
    name: 'Fetu Afahye',
    category: 'traditional_festival',
    publicHoliday: false,
    rule: usualWeekday(9, 6, 1),
    community: 'Oguaa',
    region: 'Central',
    source: `${COUNCIL}; usually the first Saturday of September, Cape Coast`,
  },
  {
    key: 'odwira',
    name: 'Odwira',
    category: 'traditional_festival',
    publicHoliday: false,
    rule: months(9, 10),
    community: 'Akuapem communities',
    region: 'Eastern',
    source: COUNCIL,
  },
  {
    key: 'kundum',
    name: 'Kundum',
    category: 'traditional_festival',
    publicHoliday: false,
    rule: months(8, 11),
    community: 'Nzema and Ahanta communities',
    region: 'Western',
    source: COUNCIL,
  },
  {
    key: 'kobine',
    name: 'Kobine',
    category: 'traditional_festival',
    publicHoliday: false,
    rule: months(9, 10),
    community: 'Lawra',
    region: 'Upper West',
    source: COUNCIL,
  },
  {
    key: 'ngmayem',
    name: 'Ngmayem',
    category: 'traditional_festival',
    publicHoliday: false,
    rule: months(10),
    community: 'Manya Krobo',
    region: 'Eastern',
    source: COUNCIL,
  },
  {
    key: 'apoo',
    name: 'Apoo',
    category: 'traditional_festival',
    publicHoliday: false,
    rule: months(3, 4),
    community: 'Wenchi and Techiman areas',
    region: 'Bono East',
    source: COUNCIL,
  },
  {
    key: 'hogbetsotso',
    name: 'Hogbetsotso',
    category: 'traditional_festival',
    publicHoliday: false,
    rule: usualWeekday(11, 6, 1),
    community: 'Anlo',
    region: 'Volta',
    source: `${COUNCIL}; usually the first Saturday of November, Anloga`,
  },
  {
    key: 'kloyosikplem',
    name: 'Kloyosikplem',
    category: 'traditional_festival',
    publicHoliday: false,
    rule: months(11),
    community: 'Yilo Krobo',
    region: 'Eastern',
    source: COUNCIL,
  },
  {
    key: 'adekyem',
    name: 'Adekyem',
    category: 'traditional_festival',
    publicHoliday: false,
    rule: { kind: 'announced' },
    community: 'Bechem',
    region: 'Ahafo',
    source: COUNCIL,
  },
  {
    key: 'akwasidae',
    name: 'Akwasidae',
    category: 'traditional_festival',
    publicHoliday: false,
    rule: { kind: 'announced' },
    community: 'Asante',
    region: 'Ashanti',
    source:
      'Every sixth Sunday (42 days) in the Akan calendar; enter the dates from the Manhyia calendar',
  },
  {
    key: 'gologo',
    name: 'Gologo',
    category: 'traditional_festival',
    publicHoliday: false,
    rule: months(3, 4),
    community: 'Talensi',
    region: 'Upper East',
    source: COUNCIL,
  },

  // ——— International occasions useful for marketing ———
  {
    key: 'valentines_day',
    name: "Valentine's Day",
    category: 'international',
    publicHoliday: false,
    rule: fixed(2, 14),
    source: 'Fixed date',
  },
  {
    key: 'womens_day',
    name: "International Women's Day",
    category: 'international',
    publicHoliday: false,
    rule: fixed(3, 8),
    source: 'United Nations',
  },
  {
    key: 'mothers_day',
    name: "Mother's Day",
    category: 'international',
    publicHoliday: false,
    rule: { kind: 'nth_weekday', month: 5, weekday: 0, nth: 2 },
    source: 'Second Sunday of May, as kept in Ghana',
  },
  {
    key: 'fathers_day',
    name: "Father's Day",
    category: 'international',
    publicHoliday: false,
    rule: { kind: 'nth_weekday', month: 6, weekday: 0, nth: 3 },
    source: 'Third Sunday of June',
  },
  {
    key: 'black_friday',
    name: 'Black Friday',
    category: 'marketing',
    publicHoliday: false,
    rule: { kind: 'nth_weekday', month: 11, weekday: 4, nth: 4, offsetDays: 1 },
    source: 'The day after the fourth Thursday of November',
  },
];
