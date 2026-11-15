/**
 * Location service configuration.
 *
 * Every value can be overridden with an environment variable (read once,
 * when the runtime is created). Defaults keep the hot path free of database
 * writes and are sized for ~2,000 captains sending GPS every 1–5 s.
 */

export type TripHistoryMode = 'off' | 'sampled' | 'all';
export type BroadcastMode = 'targeted' | 'legacy';

export interface LocationConfig {
  /** H3 resolution used for the spatial index (see docs/location-optimization-results.md). */
  h3Resolution: number;
  /** Redis key prefix. */
  keyPrefix: string;

  // ---- validation ----
  /** Packets whose device timestamp is older than this (vs. server time) are rejected. */
  maxPacketAgeMs: number;
  /** Device timestamps further in the future than this are clamped to server time + skew. */
  maxFutureSkewMs: number;
  /** Max plausible speed between two fixes, in m/s (250 km/h ≈ 69 m/s). */
  maxSpeedMps: number;
  /** Jumps shorter than this are never treated as implausible (GPS error margin). */
  gpsJitterM: number;
  /** After this many consecutive implausible fixes the new position is accepted (avoids getting stuck on a bad fix). */
  maxConsecutiveRejects: number;

  // ---- rate limiting / backpressure ----
  /** Sustained location packets per second allowed per captain. */
  ratePerSec: number;
  /** Burst size of the per-captain token bucket. */
  rateBurst: number;
  /** Global cap on location updates being processed at once; beyond it packets are dropped (OVERLOADED). */
  maxInFlight: number;
  /** Upper bound on per-captain bookkeeping entries (rate buckets, caches). */
  maxTrackedCaptains: number;

  // ---- presence ----
  /** No GPS for this long: captain is removed from the spatial index (still on duty). */
  staleAfterMs: number;
  /** No GPS for this long: captain is set offline (duty off, Driver.online=false). */
  offlineAfterMs: number;
  /** A socket session counts as live while it sent GPS within this window. */
  sessionTtlMs: number;
  /** How often the presence sweeper runs. */
  sweepIntervalMs: number;
  /** How long an offline captain's location record is kept in Redis. */
  offlineRetentionMs: number;

  // ---- persistence ----
  /** Driver location snapshot flush interval to MongoDB (0 disables snapshots). */
  persistIntervalMs: number;
  /** Max operations per bulkWrite. */
  persistBatchSize: number;
  /** Trip breadcrumb history: off | sampled | all. */
  tripHistoryMode: TripHistoryMode;
  /** Minimum time between two stored breadcrumbs of the same trip (sampled mode). */
  tripHistorySampleMs: number;
  /** Max breadcrumbs kept on Trip.allLocations ($slice). */
  tripHistoryMaxPoints: number;

  // ---- fan-out ----
  /** targeted: no global broadcasts. legacy: restore io.emit to every socket (migration fallback). */
  broadcastMode: BroadcastMode;
  /**
   * targeted mode: also emit driver:location:update to the captain's own
   * sockets (user:<id>). Off by default: the ack already carries the same
   * driver DTO, and the echo doubles socket writes per update.
   */
  selfEcho: boolean;
  /** Minimum interval between two trip:location:update emits for the same trip. */
  tripEmitMinIntervalMs: number;
  /** How long a "driver X is on active trip Y" check stays cached. */
  tripAuthTtlMs: number;
  /** How long a negative trip check stays cached. */
  tripAuthNegativeTtlMs: number;

  // ---- identity ----
  /** When true, location events require a token-authenticated socket (rejects legacy user:identify). */
  requireTokenAuth: boolean;

  // ---- redis ----
  redisCommandTimeoutMs: number;
  /** Coarse resolution written during the staged migration; independent of search activation. */
  indexWriteCoarseResolution: number;
  /** Stable instance identifier used by the shared writer-compatibility gate. */
  indexWriterId: string;

  // ---- nearby search (see docs/h3-sparse-search-investigation.md) ----
  /**
   * Resolution of the coarse parent-cell index kept next to the res-9 index
   * (0 disables it). Used only when the fine ring cover of a search radius
   * would exceed searchFineCellBudget cells.
   */
  searchCoarseResolution: number;
  /** Largest fine-cell cover read cell by cell before switching to the coarse index. */
  searchFineCellBudget: number;
  /** Hard cap on cells read by one search; beyond it the search returns complete=false. */
  searchMaxCells: number;
  /** Latency budget of one search; checked between steps; exceeded = complete=false. */
  searchTimeoutMs: number;
  /** Cells per Redis script call (calls of one step run pipelined, not one after another). */
  searchCellsPerCall: number;
}

const num = (env: NodeJS.ProcessEnv, key: string, def: number): number => {
  const raw = env[key];
  if (raw === undefined || raw === '') return def;
  const n = Number(raw);
  return Number.isFinite(n) ? n : def;
};

const bool = (env: NodeJS.ProcessEnv, key: string, def: boolean): boolean => {
  const raw = env[key];
  if (raw === undefined || raw === '') return def;
  return String(raw).toLowerCase() === 'true';
};

const oneOf = <T extends string>(
  env: NodeJS.ProcessEnv,
  key: string,
  allowed: readonly T[],
  def: T,
): T => {
  const raw = env[key] as T | undefined;
  return raw && allowed.includes(raw) ? raw : def;
};

export const DEFAULT_LOCATION_CONFIG: LocationConfig = {
  h3Resolution: 9,
  keyPrefix: 'loc:',
  maxPacketAgeMs: 2 * 60_000,
  maxFutureSkewMs: 30_000,
  maxSpeedMps: 70,
  gpsJitterM: 150,
  maxConsecutiveRejects: 3,
  ratePerSec: 2,
  rateBurst: 5,
  maxInFlight: 5_000,
  maxTrackedCaptains: 50_000,
  staleAfterMs: 30_000,
  offlineAfterMs: 10 * 60_000,
  sessionTtlMs: 30_000,
  sweepIntervalMs: 10_000,
  offlineRetentionMs: 24 * 60 * 60_000,
  persistIntervalMs: 30_000,
  persistBatchSize: 500,
  tripHistoryMode: 'sampled',
  tripHistorySampleMs: 10_000,
  tripHistoryMaxPoints: 5_000,
  broadcastMode: 'targeted',
  selfEcho: false,
  tripEmitMinIntervalMs: 900,
  tripAuthTtlMs: 15_000,
  tripAuthNegativeTtlMs: 5_000,
  requireTokenAuth: false,
  redisCommandTimeoutMs: 1_000,
  indexWriteCoarseResolution: 0,
  indexWriterId: '',
  searchCoarseResolution: 0,
  searchFineCellBudget: 2_500,
  searchMaxCells: 20_000,
  searchTimeoutMs: 2_000,
  searchCellsPerCall: 500,
};

export const loadLocationConfig = (
  env: NodeJS.ProcessEnv = process.env,
  overrides: Partial<LocationConfig> = {},
): LocationConfig => {
  const d = DEFAULT_LOCATION_CONFIG;
  const cfg: LocationConfig = {
    h3Resolution: num(env, 'LOCATION_H3_RESOLUTION', d.h3Resolution),
    keyPrefix: env.LOCATION_KEY_PREFIX || d.keyPrefix,
    maxPacketAgeMs: num(env, 'LOCATION_MAX_PACKET_AGE_MS', d.maxPacketAgeMs),
    maxFutureSkewMs: num(env, 'LOCATION_MAX_FUTURE_SKEW_MS', d.maxFutureSkewMs),
    maxSpeedMps: num(env, 'LOCATION_MAX_SPEED_MPS', d.maxSpeedMps),
    gpsJitterM: num(env, 'LOCATION_GPS_JITTER_M', d.gpsJitterM),
    maxConsecutiveRejects: num(env, 'LOCATION_MAX_CONSECUTIVE_REJECTS', d.maxConsecutiveRejects),
    ratePerSec: num(env, 'LOCATION_RATE_PER_SEC', d.ratePerSec),
    rateBurst: num(env, 'LOCATION_RATE_BURST', d.rateBurst),
    maxInFlight: num(env, 'LOCATION_MAX_IN_FLIGHT', d.maxInFlight),
    maxTrackedCaptains: num(env, 'LOCATION_MAX_TRACKED_CAPTAINS', d.maxTrackedCaptains),
    staleAfterMs: num(env, 'LOCATION_STALE_AFTER_MS', d.staleAfterMs),
    offlineAfterMs: num(env, 'LOCATION_OFFLINE_AFTER_MS', d.offlineAfterMs),
    sessionTtlMs: num(env, 'LOCATION_SESSION_TTL_MS', d.sessionTtlMs),
    sweepIntervalMs: num(env, 'LOCATION_SWEEP_INTERVAL_MS', d.sweepIntervalMs),
    offlineRetentionMs: num(env, 'LOCATION_OFFLINE_RETENTION_MS', d.offlineRetentionMs),
    persistIntervalMs: num(env, 'LOCATION_PERSIST_INTERVAL_MS', d.persistIntervalMs),
    persistBatchSize: num(env, 'LOCATION_PERSIST_BATCH_SIZE', d.persistBatchSize),
    tripHistoryMode: oneOf(env, 'LOCATION_TRIP_HISTORY', ['off', 'sampled', 'all'] as const, d.tripHistoryMode),
    tripHistorySampleMs: num(env, 'LOCATION_TRIP_HISTORY_SAMPLE_MS', d.tripHistorySampleMs),
    tripHistoryMaxPoints: num(env, 'LOCATION_TRIP_HISTORY_MAX_POINTS', d.tripHistoryMaxPoints),
    broadcastMode: oneOf(env, 'LOCATION_BROADCAST_MODE', ['targeted', 'legacy'] as const, d.broadcastMode),
    selfEcho: bool(env, 'LOCATION_SELF_ECHO', d.selfEcho),
    tripEmitMinIntervalMs: num(env, 'LOCATION_TRIP_EMIT_MIN_INTERVAL_MS', d.tripEmitMinIntervalMs),
    tripAuthTtlMs: num(env, 'LOCATION_TRIP_AUTH_TTL_MS', d.tripAuthTtlMs),
    tripAuthNegativeTtlMs: num(env, 'LOCATION_TRIP_AUTH_NEGATIVE_TTL_MS', d.tripAuthNegativeTtlMs),
    requireTokenAuth: bool(env, 'LOCATION_REQUIRE_TOKEN_AUTH', d.requireTokenAuth),
    redisCommandTimeoutMs: num(env, 'LOCATION_REDIS_COMMAND_TIMEOUT_MS', d.redisCommandTimeoutMs),
    indexWriteCoarseResolution: num(env, 'LOCATION_INDEX_WRITE_COARSE_RESOLUTION', d.indexWriteCoarseResolution),
    indexWriterId: env.LOCATION_INDEX_WRITER_ID || d.indexWriterId,
    searchCoarseResolution: num(env, 'LOCATION_SEARCH_COARSE_RESOLUTION', d.searchCoarseResolution),
    searchFineCellBudget: num(env, 'LOCATION_SEARCH_FINE_CELL_BUDGET', d.searchFineCellBudget),
    searchMaxCells: num(env, 'LOCATION_SEARCH_MAX_CELLS', d.searchMaxCells),
    searchTimeoutMs: num(env, 'LOCATION_SEARCH_TIMEOUT_MS', d.searchTimeoutMs),
    searchCellsPerCall: num(env, 'LOCATION_SEARCH_CELLS_PER_CALL', d.searchCellsPerCall),
    ...overrides,
  };
  if (!Number.isInteger(cfg.h3Resolution) || cfg.h3Resolution < 0 || cfg.h3Resolution > 15) cfg.h3Resolution = d.h3Resolution;
  if (cfg.offlineAfterMs < cfg.staleAfterMs) cfg.offlineAfterMs = cfg.staleAfterMs;
  // The coarse index must be strictly coarser than the fine one (0 = off).
  if (!(Number.isInteger(cfg.searchCoarseResolution) && cfg.searchCoarseResolution > 0 && cfg.searchCoarseResolution < cfg.h3Resolution)) {
    cfg.searchCoarseResolution = 0;
  }
  if (!(Number.isInteger(cfg.indexWriteCoarseResolution) &&
    cfg.indexWriteCoarseResolution > 0 &&
    cfg.indexWriteCoarseResolution < cfg.h3Resolution)) cfg.indexWriteCoarseResolution = 0;
  if (cfg.indexWriterId && !/^[A-Za-z0-9._-]{1,128}$/.test(cfg.indexWriterId)) {
    throw new Error('LOCATION_INDEX_WRITER_ID must use safe identifier characters');
  }
  if (cfg.searchCellsPerCall < 1) cfg.searchCellsPerCall = d.searchCellsPerCall;
  return cfg;
};
