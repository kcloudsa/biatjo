/**
 * Order distribution configuration (env, read once when the dispatcher is
 * created). Defaults are starting values for testing, not business rules.
 */

export type DispatchStrategy = 'legacy' | 'h3';
/** How scheduled trips are distributed in h3 mode: like today (all online captains) or by proximity. */
export type ScheduledMode = 'broadcast' | 'h3';

export interface DispatchConfig {
  /** legacy = today's broadcast to every online captain; h3 = targeted waves. */
  strategy: DispatchStrategy;
  /** Captains offered per wave. */
  batchSize: number;
  /** How long an offer stays open before the next wave (ms). */
  offerTimeoutMs: number;
  /** Max open offers for one trip at any time. */
  maxPendingPerTrip: number;
  /** Max offers ever made for one trip (all waves, incl. replacements after declines). */
  maxOffersPerTrip: number;
  /** Number of waves before the rider is told no captain was found. */
  maxWaves: number;
  /** Wave 1 radius; doubles every wave; the last wave uses maxRadiusM. */
  initialRadiusM: number;
  /** Largest pickup distance searched (straight-line metres, not road distance). */
  maxRadiusM: number;
  /** Candidates read from the spatial index per wave (nearest first). */
  searchLimit: number;
  /**
   * When every candidate of a search is filtered out (busy, reserved, …) and
   * the search was saturated (returned `searchLimit` captains), the next
   * nearest are read, up to this many candidates per wave. Beyond it the wave
   * is reported as incomplete, never as "no captain".
   */
  maxCandidateScan: number;
  /** Distribution lease TTL; renewed at every wave and decline. */
  leaseTtlMs: number;
  /** A captain holding this many open offers is not offered more (RESERVED). */
  maxOffersPerCaptain: number;
  /** Match Trip.carKind / Trip.transportType against the captain's Car (no such rule existed before: default off). */
  matchVehicle: boolean;
  scheduledMode: ScheduledMode;
  /** Max trips being distributed at once by this process (bounds timers / memory). */
  maxActiveDispatches: number;
  /** MongoDB fallback search (Redis down): ignore snapshots older than this. */
  fallbackMaxAgeMs: number;
  keyPrefix: string;
}

const num = (env: NodeJS.ProcessEnv, key: string, def: number, min = 0) => {
  const raw = env[key];
  if (raw === undefined || raw === '') return def;
  const n = Number(raw);
  return Number.isFinite(n) && n >= min ? n : def;
};
const bool = (env: NodeJS.ProcessEnv, key: string, def: boolean) => {
  const raw = env[key];
  return raw === undefined || raw === '' ? def : String(raw).toLowerCase() === 'true';
};

export const loadDispatchConfig = (
  env: NodeJS.ProcessEnv = process.env,
  overrides: Partial<DispatchConfig> = {},
): DispatchConfig => {
  const cfg: DispatchConfig = {
    strategy: env.DISPATCH_STRATEGY === 'h3' ? 'h3' : 'legacy',
    batchSize: num(env, 'DISPATCH_BATCH_SIZE', 5, 1),
    offerTimeoutMs: num(env, 'DISPATCH_OFFER_TIMEOUT_MS', 10_000, 100),
    maxPendingPerTrip: num(env, 'DISPATCH_MAX_CANDIDATES', 20, 1),
    maxOffersPerTrip: num(env, 'DISPATCH_MAX_OFFERS_PER_TRIP', 40, 1),
    maxWaves: num(env, 'DISPATCH_MAX_WAVES', 4, 1),
    initialRadiusM: num(env, 'DISPATCH_INITIAL_RADIUS_M', 3_000, 100),
    // Legacy searched up to 50 km; keep that reach for the last wave.
    maxRadiusM: num(env, 'DISPATCH_MAX_RADIUS_M', 50_000, 100),
    searchLimit: num(env, 'DISPATCH_SEARCH_LIMIT', 50, 1),
    maxCandidateScan: num(env, 'DISPATCH_MAX_CANDIDATE_SCAN', 500, 1),
    leaseTtlMs: num(env, 'DISPATCH_LEASE_TTL_MS', 0, 0),
    maxOffersPerCaptain: num(env, 'DISPATCH_MAX_OFFERS_PER_CAPTAIN', 1, 1),
    matchVehicle: bool(env, 'DISPATCH_MATCH_VEHICLE', false),
    scheduledMode: env.DISPATCH_SCHEDULED_MODE === 'h3' ? 'h3' : 'broadcast',
    maxActiveDispatches: num(env, 'DISPATCH_MAX_ACTIVE', 10_000, 1),
    fallbackMaxAgeMs: num(env, 'DISPATCH_FALLBACK_MAX_AGE_MS', 2 * 60_000, 1_000),
    keyPrefix: env.DISPATCH_KEY_PREFIX || 'dsp:',
    ...overrides,
  };
  if (cfg.initialRadiusM > cfg.maxRadiusM) cfg.initialRadiusM = cfg.maxRadiusM;
  if (cfg.batchSize > cfg.maxPendingPerTrip) cfg.batchSize = cfg.maxPendingPerTrip;
  if (cfg.maxCandidateScan < cfg.searchLimit) cfg.maxCandidateScan = cfg.searchLimit;
  // Default lease: two offer timeouts (renewed every wave), at least 15 s.
  if (!cfg.leaseTtlMs) cfg.leaseTtlMs = Math.max(cfg.offerTimeoutMs * 2, 15_000);
  return cfg;
};

/** Radius of wave n (1-based): doubles from initialRadiusM; the last wave covers maxRadiusM. */
export const waveRadiusM = (cfg: DispatchConfig, wave: number) =>
  wave >= cfg.maxWaves ? cfg.maxRadiusM : Math.min(cfg.initialRadiusM * 2 ** (wave - 1), cfg.maxRadiusM);
