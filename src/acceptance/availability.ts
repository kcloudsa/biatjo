import type Redis from 'ioredis';
import { Trip } from '../models/TripModel';
import { ACTIVE_TRIP_STATUSES } from '../SocketEvent/scheduledTrips';
import type { LocationStore } from '../location/store/LocationStore';
import type { AvailabilityState } from '../location/types';

/**
 * Captain availability in the Redis location store is a FAST FILTER for
 * dispatch. It is always derived from MongoDB (the active trip of the
 * captain) and written only after the database has committed:
 *
 *   no active trip            → available
 *   trip status 'accepted'    → reserved
 *   on the way / arrived / running → on_trip
 *
 * Acceptance never reads it: the unique index one_active_trip_per_driver is
 * the authority, so a stale Redis value can never allow a second assignment.
 * If a Redis write fails, `reconcile()` (every AVAILABILITY_RECONCILE_MS)
 * repairs it from MongoDB.
 */
export const stateForStatus = (status?: string | null): AvailabilityState =>
  !status ? 'available' : status === 'accepted' ? 'reserved' : 'on_trip';

/** Captains this deployment marked non-available (so reconcile can release them). */
interface Tracker {
  add(id: string): Promise<void>;
  remove(id: string): Promise<void>;
  list(): Promise<string[]>;
}

const memoryTracker = (): Tracker => {
  const s = new Set<string>();
  return {
    add: async (id) => void s.add(id),
    remove: async (id) => void s.delete(id),
    list: async () => [...s],
  };
};

const redisTracker = (r: Redis, key: string): Tracker => ({
  add: async (id) => void (await r.sadd(key, id)),
  remove: async (id) => void (await r.srem(key, id)),
  list: () => r.smembers(key),
});

export class CaptainAvailability {
  failures = 0;
  private readonly tracker: Tracker;

  constructor(
    private readonly store: LocationStore | null,
    redis?: Redis | null,
    keyPrefix = 'avail:',
  ) {
    this.tracker = redis ? redisTracker(redis, `${keyPrefix}nonavailable`) : memoryTracker();
  }

  private async write(captainId: string, state: AvailabilityState) {
    if (!this.store) return;
    await this.store.setAvailability(captainId, state);
    if (state === 'available') await this.tracker.remove(captainId);
    else await this.tracker.add(captainId);
  }

  /** Sets a known state (right after a commit). Never throws. */
  async set(captainId: string, state: AvailabilityState) {
    try {
      await this.write(captainId, state);
    } catch {
      this.failures++;
    }
  }

  /** Re-derives one captain's state from MongoDB. Never throws. */
  async refresh(captainId: string) {
    try {
      const t = await Trip.findOne({ driverId: captainId, status: { $in: ACTIVE_TRIP_STATUSES } }, { status: 1 }).lean();
      await this.write(captainId, stateForStatus(t?.status));
    } catch {
      this.failures++;
    }
  }

  /**
   * Repairs Redis from MongoDB: every captain with an active trip gets
   * reserved/on_trip; every captain previously marked non-available without
   * an active trip goes back to available. Cost: one MongoDB query (active
   * trips only) + one Redis write per affected captain.
   */
  async reconcile(): Promise<{ checked: number }> {
    if (!this.store) return { checked: 0 };
    const active = await Trip.find({ status: { $in: ACTIVE_TRIP_STATUSES }, driverId: { $ne: null } }, { driverId: 1, status: 1 }).lean();
    const want = new Map<string, AvailabilityState>();
    for (const t of active) if (t.driverId) want.set(t.driverId, stateForStatus(t.status));
    for (const id of await this.tracker.list()) if (!want.has(id)) want.set(id, 'available');
    for (const [id, state] of want) {
      try {
        await this.write(id, state);
      } catch {
        this.failures++;
      }
    }
    return { checked: want.size };
  }
}

let current: CaptainAvailability | null = null;
export const setCaptainAvailability = (a: CaptainAvailability | null) => {
  current = a;
};
export const getCaptainAvailability = () => current;
/** Best-effort refresh after a trip status change (cancel, start, complete…). */
export const refreshCaptainAvailability = (captainId?: string | null) => {
  if (current && captainId) void current.refresh(captainId);
};
