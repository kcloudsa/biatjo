import { Driver } from '../models/DriverModel';
import { Trip } from '../models/TripModel';
import CarModel from '../models/carModel';
import { ACTIVE_TRIP_STATUSES } from '../SocketEvent/scheduledTrips';
import type { NearbyCaptain } from '../location/types';

export interface VehicleRequirement {
  carKind?: string;
  transportType?: number;
}

/**
 * Durable (MongoDB) side of captain eligibility. Every method is ONE query
 * for the whole candidate list: never one query per captain.
 */
export interface DispatchEligibility {
  /** Captains among `ids` that hold an active trip (accepted … running): authoritative "busy". */
  busyCaptains(ids: string[]): Promise<Set<string>>;
  /** Captains among `ids` whose Car matches the trip's vehicle requirement. */
  vehicleMatches(ids: string[], req: VehicleRequirement): Promise<Set<string>>;
  /** Is the trip still open for distribution (not taken, cancelled or completed)? */
  tripOpen(tripId: string): Promise<boolean>;
  /** Open trips among `tripIds` with the fields needed to re-send offers. */
  openTrips(tripIds: string[]): Promise<any[]>;
  /** Fallback search when the Redis location index is unavailable or its search was cut short. */
  nearbyFromSnapshots(lat: number, lng: number, radiusM: number, limit: number, maxAgeMs: number, exclude?: string[]): Promise<NearbyCaptain[]>;
}

export const OPEN_STATUSES = ['requested', 'negotiating'];

export class MongoDispatchEligibility implements DispatchEligibility {
  /** Number of MongoDB operations issued (benchmarks / tests). */
  queries = 0;

  async busyCaptains(ids: string[]) {
    if (!ids.length) return new Set<string>();
    this.queries++;
    const busy: string[] = await Trip.distinct('driverId', { driverId: { $in: ids }, status: { $in: ACTIVE_TRIP_STATUSES } });
    return new Set(busy.map(String));
  }

  async vehicleMatches(ids: string[], req: VehicleRequirement) {
    if (!ids.length) return new Set<string>();
    this.queries++;
    const filter: Record<string, unknown> = { userId: { $in: ids } };
    if (req.carKind) filter.carKind = req.carKind;
    if (req.transportType !== undefined && req.transportType !== null) filter.TransPortType = req.transportType;
    const cars = await CarModel.find(filter, { userId: 1 }).lean();
    return new Set(cars.map((c: any) => String(c.userId)));
  }

  async tripOpen(tripId: string) {
    this.queries++;
    return !!(await Trip.exists({ _id: tripId, status: { $in: OPEN_STATUSES }, driverId: null }));
  }

  async openTrips(tripIds: string[]) {
    if (!tripIds.length) return [];
    this.queries++;
    return Trip.find(
      { _id: { $in: tripIds }, status: { $in: OPEN_STATUSES }, driverId: null },
      { allLocations: 0, negotiations: 0 },
    ).lean();
  }

  async nearbyFromSnapshots(lat: number, lng: number, radiusM: number, limit: number, maxAgeMs: number, exclude: string[] = []) {
    this.queries++;
    const docs = await Driver.aggregate([
      {
        $geoNear: {
          near: { type: 'Point', coordinates: [lng, lat] },
          key: 'location',
          spherical: true,
          maxDistance: radiusM,
          distanceField: 'distanceM',
          query: {
            online: true,
            'lastLocation.updatedAt': { $gte: new Date(Date.now() - maxAgeMs) },
            ...(exclude.length ? { driverId: { $nin: exclude } } : {}),
          },
        },
      },
      { $limit: limit },
      { $project: { driverId: 1, lastLocation: 1, distanceM: 1 } },
    ]);
    return docs.map((d: any) => ({
      captainId: d.driverId,
      lat: d.lastLocation?.lat,
      lng: d.lastLocation?.lng,
      distanceM: d.distanceM,
      availability: 'available' as const,
      lastUpdateAt: new Date(d.lastLocation?.updatedAt).getTime(),
    }));
  }
}
