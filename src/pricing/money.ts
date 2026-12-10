/**
 * Money is kept in pesewas (GH₵ 1 = 100 pesewas) as whole numbers, so adding and
 * multiplying never drifts. The API speaks cedis with at most 2 decimals, as the pages do.
 */
export const toPesewas = (cedis: number) => Math.round(cedis * 100);
export const toCedis = (pesewas: number) => pesewas / 100;

/** True when a cedi amount has at most 2 decimals (12.5 and 12.55, not 12.555). */
export const hasTwoDecimals = (v: number) => Math.abs(v * 100 - Math.round(v * 100)) < 1e-6;

/** A whole cedi amount for the fare the customer pays in cash, rounded half up. */
export const wholeCedis = (pesewas: number) => Math.round(pesewas / 100) * 100;
