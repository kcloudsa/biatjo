import { Driver } from '../models/DriverModel';
import { Trip } from '../models/TripModel';
import UserModel from '../models/userModel';
import { ACTIVE_TRIP_STATUSES } from '../SocketEvent/scheduledTrips';

export interface SnapshotItem {
  captainId: string;
  lat: number;
  lng: number;
  /** Server receive time of the fix. */
  receivedAt: number;
}

export interface TripPoint {
  lat: number;
  lng: number;
  updatedAt: Date;
}

export interface ActiveTripInfo {
  tripId: string;
  riderId: string;
  status: string;
}

/**
 * Durable side of the location service (MongoDB). Only called for duty
 * changes, cache misses and batched/sampled persistence, never once per raw
 * GPS packet. Injected so tests can count or fail database calls.
 */
export interface LocationSink {
  /** Bulk-writes the latest position of many captains (conditional: never moves a record backwards in time). */
  writeDriverSnapshots(items: SnapshotItem[]): Promise<void>;
  /** Stores a trip breadcrumb / lastDriverLocation. Returns false when the trip is no longer active for this driver. */
  writeTripPoint(tripId: string, driverId: string, point: TripPoint, pushHistory: boolean, maxPoints: number): Promise<boolean>;
  findActiveTrip(tripId: string, driverId: string): Promise<ActiveTripInfo | null>;
  /** Driver.online from MongoDB (used to rebuild Redis state after a Redis restart). */
  loadDriverDuty(captainId: string): Promise<{ exists: boolean; online: boolean }>;
  getUserRole(captainId: string): Promise<string | null>;
  /** Duty change. Returns the updated driver document (lean) or null if there is no Driver record. */
  setDuty(captainId: string, online: boolean, lat: number, lng: number, at: Date): Promise<Record<string, unknown> | null>;
  /** Sets captains offline after a long silence, unless they came back online since `silentSince`. */
  markOffline(captainIds: string[], silentSince: Date): Promise<number>;
}

export class MongoLocationSink implements LocationSink {
  async writeDriverSnapshots(items: SnapshotItem[]): Promise<void> {
    if (!items.length) return;
    await Driver.bulkWrite(
      items.map((it) => {
        const at = new Date(it.receivedAt);
        return {
          updateOne: {
            filter: {
              driverId: it.captainId,
              $or: [{ 'lastLocation.updatedAt': { $lt: at } }, { lastLocation: null }],
            },
            update: {
              $set: {
                lastLocation: { lat: it.lat, lng: it.lng, updatedAt: at },
                location: { type: 'Point', coordinates: [it.lng, it.lat] },
                lastOnlineAt: at,
              },
            },
          },
        };
      }),
      { ordered: false },
    );
  }

  async writeTripPoint(
    tripId: string,
    driverId: string,
    point: TripPoint,
    pushHistory: boolean,
    maxPoints: number,
  ): Promise<boolean> {
    const update: Record<string, unknown> = { $set: { lastDriverLocation: point } };
    if (pushHistory) update.$push = { allLocations: { $each: [point], $slice: -maxPoints } };
    const res = await Trip.updateOne(
      { _id: tripId, driverId, status: { $in: ACTIVE_TRIP_STATUSES } },
      update,
    );
    return res.matchedCount === 1;
  }

  async findActiveTrip(tripId: string, driverId: string): Promise<ActiveTripInfo | null> {
    const t = await Trip.findOne(
      { _id: tripId, driverId, status: { $in: ACTIVE_TRIP_STATUSES } },
      { riderId: 1, status: 1 },
    ).lean();
    return t ? { tripId: String(t._id), riderId: t.riderId, status: t.status } : null;
  }

  async loadDriverDuty(captainId: string) {
    const d = await Driver.findOne({ driverId: captainId }, { online: 1 }).lean();
    return { exists: !!d, online: !!d?.online };
  }

  async getUserRole(captainId: string): Promise<string | null> {
    const u: any = await UserModel.findOne({ userID: captainId }, { role: 1 }).lean();
    return u?.role ?? null;
  }

  async setDuty(captainId: string, online: boolean, lat: number, lng: number, at: Date) {
    return Driver.findOneAndUpdate(
      { driverId: captainId },
      {
        $set: {
          lastLocation: { lat, lng, updatedAt: at },
          location: { type: 'Point', coordinates: [lng, lat] },
          online,
          lastOnlineAt: at,
        },
      },
      { new: true },
    ).lean();
  }

  async markOffline(captainIds: string[], silentSince: Date): Promise<number> {
    if (!captainIds.length) return 0;
    const res = await Driver.updateMany(
      {
        driverId: { $in: captainIds },
        online: true,
        $or: [{ lastOnlineAt: { $lte: silentSince } }, { lastOnlineAt: null }],
      },
      { $set: { online: false } },
    );
    return res.modifiedCount;
  }
}
