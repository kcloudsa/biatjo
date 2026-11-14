import type {
  AvailabilityState,
  CaptainLocation,
  LocationFix,
  NearbyQuery,
  NearbyResult,
  SweepResult,
  UpdateResult,
} from '../types';

/** Settings a store needs; a subset of LocationConfig. */
export interface StoreOptions {
  h3Resolution: number;
  maxSpeedMps: number;
  gpsJitterM: number;
  maxConsecutiveRejects: number;
  sessionTtlMs: number;
  staleAfterMs: number;
  offlineAfterMs: number;
  offlineRetentionMs: number;
}

/** A candidate read from a set of H3 cells, before distance filtering. */
export interface CellCandidate {
  captainId: string;
  lat: number;
  lng: number;
  availability: AvailabilityState;
  lastUpdateAt: number;
}

/**
 * Shared in-memory location store (Redis in production, process memory as a
 * single-instance fallback). Holds only ephemeral state: current position,
 * H3 cell membership, duty/availability and live sessions. It is never the
 * source of truth for trips or payments.
 */
export interface LocationStore {
  readonly kind: 'redis' | 'memory';

  /** Duty on: stores the position, indexes the captain and registers the session. */
  setOnline(fix: LocationFix): Promise<void>;
  /** Duty off: removes the captain from the index and drops its sessions. */
  setOffline(captainId: string): Promise<void>;
  /** Atomically applies a GPS fix (ordering, plausibility, cell move, session heartbeat). */
  update(fix: LocationFix): Promise<UpdateResult>;
  /**
   * Ends one socket session. Returns the number of other live sessions; when
   * none remain the captain is removed from the index (duty is unchanged).
   */
  endSession(captainId: string, sessionId: string, now: number): Promise<number>;
  /** Sets dispatch availability; returns false when the captain has no record. */
  setAvailability(captainId: string, state: AvailabilityState): Promise<boolean>;
  get(captainId: string): Promise<CaptainLocation | null>;
  /** Reads the members of the given cells, keeping captains seen at/after minReceivedAt. */
  readCells(cells: string[], minReceivedAt: number, availableOnly: boolean): Promise<{ scanned: number; candidates: CellCandidate[] }>;
  /** Removes stale captains from the index and sets long-silent captains offline. */
  sweep(now: number): Promise<SweepResult>;
  ping(): Promise<void>;
  close(): Promise<void>;
}

export type { NearbyQuery, NearbyResult };
