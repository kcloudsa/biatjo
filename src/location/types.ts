/** Duty: the captain's own on/off switch (driver:online / driver:offline). */
export type DutyState = 'online' | 'offline';

/** What dispatch may do with an on-duty captain. */
export type AvailabilityState = 'available' | 'reserved' | 'on_trip';

/**
 * Presence is derived, never stored as a flag that can go stale:
 *  - connected: on duty and sent GPS within staleAfterMs (searchable)
 *  - stale:     on duty, no live session / no recent GPS (not searchable)
 *  - offline:   duty off
 */
export type PresenceState = 'connected' | 'stale' | 'offline';

/** Current location record of one captain, as kept in the location store. */
export interface CaptainLocation {
  captainId: string;
  lat: number;
  lng: number;
  /** H3 cell at the configured resolution. */
  cell: string;
  /** Device time of the fix (epoch ms), or server time when the client did not send one. */
  lastUpdateAt: number;
  /** Server receive time (epoch ms). */
  serverReceivedAt: number;
  /** Client sequence number of the fix (per session), if sent. */
  seq: number | null;
  /** Session (instanceId:socketId) that sent the fix. */
  sessionId: string;
  /** Version incremented on every accepted write. */
  version: number;
  duty: DutyState;
  availability: AvailabilityState;
  /** True while the captain is a member of its H3 cell set. */
  indexed: boolean;
}

/** A validated GPS fix ready for the store. */
export interface LocationFix {
  captainId: string;
  lat: number;
  lng: number;
  cell: string;
  /** Ordering timestamp: device time (clamped) or server time. */
  ts: number;
  seq: number | null;
  serverReceivedAt: number;
  sessionId: string;
}

export type UpdateOutcome =
  | 'OK'
  | 'DUPLICATE'
  | 'STALE'
  | 'IMPLAUSIBLE'
  | 'NOT_ONLINE'
  | 'NO_STATE';

export interface UpdateResult {
  outcome: UpdateOutcome;
  previousCell?: string | null;
  version?: number;
}

export interface NearbyQuery {
  lat: number;
  lng: number;
  /** Search radius in metres (straight-line, not road distance). */
  radiusM: number;
  /** Return at most this many captains (nearest first). */
  limit?: number;
  /** Only captains whose availability is 'available'. Default true. */
  availableOnly?: boolean;
  /** Expand from this radius up to radiusM until `limit` captains are found. */
  initialRadiusM?: number;
  /** Captains to leave out (they do not count towards `limit`). */
  exclude?: ReadonlySet<string>;
}

export interface NearbyCaptain {
  captainId: string;
  lat: number;
  lng: number;
  /** Great-circle distance in metres. NOT road distance or ETA. */
  distanceM: number;
  availability: AvailabilityState;
  lastUpdateAt: number;
}

export interface NearbyResult {
  captains: NearbyCaptain[];
  /** Radius (m) actually covered when the search stopped. */
  searchedRadiusM: number;
  /** H3 cells read from the store. */
  cellsQueried: number;
  /** Store members read before distance filtering. */
  candidatesScanned: number;
  /**
   * True when every captain within searchedRadiusM was examined AND the search
   * either reached radiusM or stopped because `limit` captains were found
   * inside the covered radius. False when a cell or latency budget cut it
   * short: an empty result then does NOT mean "no captain within radiusM".
   */
  complete: boolean;
  /** Why the search stopped early (only when complete=false). */
  truncatedReason?: 'cell_budget' | 'time_budget' | 'index_unavailable';
  /** Cost breakdown of the search. */
  stats: {
    fineCells: number;
    coarseCells: number;
    /** Redis script calls (≈ network round trips; calls of one step are pipelined). */
    storeCalls: number;
    /** Time spent computing H3 covers (CPU), ms. */
    h3Ms: number;
    /** Time spent waiting for the store, ms. */
    storeMs: number;
  };
}

export interface SweepResult {
  /** Captains removed from the spatial index (stale, still on duty). */
  unindexed: string[];
  /** Captains set offline after offlineAfterMs without GPS. */
  offlined: string[];
}
