import { Server, Socket } from 'socket.io';
import { registerLocationEvents } from '../location/socketHandlers';
import type { LocationRuntime } from '../location/runtime';

export interface DriverLocationPayload {
  driverId: string;
  tripId: string;
  lat: number;
  lng: number;
  /** Optional device timestamp of the fix (epoch ms). */
  ts?: number;
  /** Optional per-session sequence number. */
  seq?: number;
}

/**
 * Captain presence and location events (driver:online, driver:offline,
 * driver:location, trip:location). Implemented by the location service in
 * src/location; see docs/location-optimization-results.md.
 */
export default (io: Server, socket: Socket, location: LocationRuntime) => {
  registerLocationEvents(io, socket, location);
};
