/**
 * Money amounts (trip fares).
 *
 * Fares are stored as Number (existing schema). To compare and store them
 * without floating-point drift they are normalised to integer minor units
 * first. MINOR_UNIT_DECIMALS = 3 matches the Libyan dinar (1 LYD = 1000
 * dirham); amounts with more decimals are rounded to the nearest minor unit.
 * See docs/pricing-integrity.md (Decimal128 migration is a recommendation,
 * not done here).
 */
export const MINOR_UNIT_DECIMALS = 3;
const FACTOR = 10 ** MINOR_UNIT_DECIMALS;
/** Upper bound for a single fare (sanity limit against garbage input). */
export const MAX_FARE = 1_000_000;

export const toMinorUnits = (amount: number): number => Math.round(amount * FACTOR);

/** Parses a client amount: finite, > 0, ≤ MAX_FARE, rounded to minor units. Null when invalid. */
export const normalizeAmount = (value: unknown): number | null => {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0 || n > MAX_FARE) return null;
  return toMinorUnits(n) / FACTOR;
};

/** Equality in minor units. */
export const sameAmount = (a: number, b: number): boolean => toMinorUnits(a) === toMinorUnits(b);
