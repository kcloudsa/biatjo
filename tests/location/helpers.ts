import Redis from 'ioredis';
import { DEFAULT_LOCATION_CONFIG, type LocationConfig } from '../../src/location/config';
import { cellFor } from '../../src/location/geo';
import type { ActiveTripInfo, LocationSink, SnapshotItem, TripPoint } from '../../src/location/sink';
import type { LocationFix } from '../../src/location/types';

export const TEST_REDIS_URL = process.env.TEST_REDIS_URL || 'redis://127.0.0.1:6379/15';

/** Connects to the test Redis, or returns null when it is not reachable. */
export const tryRedis = async (url = TEST_REDIS_URL): Promise<Redis | null> => {
  const r = new Redis(url, {
    lazyConnect: true,
    maxRetriesPerRequest: 1,
    connectTimeout: 1500,
    retryStrategy: () => null,
    enableAutoPipelining: true,
  });
  try {
    await r.connect();
    await r.ping();
    return r;
  } catch {
    r.disconnect();
    // eslint-disable-next-line no-console
    console.warn(`Redis not reachable at ${url}; Redis-backed location tests are skipped`);
    return null;
  }
};

export const uniquePrefix = (name: string) =>
  `test:${name}:${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}:`;

export const deleteByPrefix = async (r: Redis, prefix: string) => {
  let cursor = '0';
  do {
    const [next, keys] = await r.scan(cursor, 'MATCH', `${prefix}*`, 'COUNT', 1000);
    cursor = next;
    if (keys.length) await r.del(...keys);
  } while (cursor !== '0');
};

export const testConfig = (over: Partial<LocationConfig> = {}): LocationConfig => ({
  ...DEFAULT_LOCATION_CONFIG,
  persistIntervalMs: 0,
  sweepIntervalMs: 0,
  ...over,
});

export const makeFix = (
  captainId: string,
  lat: number,
  lng: number,
  ts: number,
  extra: Partial<LocationFix> = {},
  res = DEFAULT_LOCATION_CONFIG.h3Resolution,
): LocationFix => ({
  captainId,
  lat,
  lng,
  cell: cellFor(lat, lng, res),
  ts,
  seq: null,
  serverReceivedAt: ts,
  sessionId: 'i1:s1',
  ...extra,
});

/** Moves a point by metres north/east (small distances). */
export const offset = (lat: number, lng: number, northM: number, eastM: number): [number, number] => {
  const dLat = northM / 111_320;
  const dLng = eastM / (111_320 * Math.cos((lat * Math.PI) / 180));
  return [lat + dLat, lng + dLng];
};

/** Deterministic PRNG (mulberry32) so benchmarks and tests are reproducible. */
export const rng = (seed: number) => () => {
  let t = (seed += 0x6d2b79f5);
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

/** In-memory LocationSink that counts every database call. */
export class FakeSink implements LocationSink {
  calls = { snapshots: 0, snapshotItems: 0, tripPoints: 0, findActiveTrip: 0, loadDuty: 0, role: 0, setDuty: 0, markOffline: 0 };
  activeTrips = new Map<string, ActiveTripInfo & { driverId: string }>();
  drivers = new Map<string, { online: boolean }>();
  roles = new Map<string, string>();
  snapshots = new Map<string, SnapshotItem>();
  tripPoints: { tripId: string; point: TripPoint; pushed: boolean }[] = [];
  failSnapshots = false;

  async writeDriverSnapshots(items: SnapshotItem[]) {
    this.calls.snapshots++;
    if (this.failSnapshots) throw new Error('mongo down');
    this.calls.snapshotItems += items.length;
    for (const it of items) this.snapshots.set(it.captainId, it);
  }
  async writeTripPoint(tripId: string, driverId: string, point: TripPoint, pushHistory: boolean) {
    this.calls.tripPoints++;
    this.tripPoints.push({ tripId, point, pushed: pushHistory });
    const t = this.activeTrips.get(tripId);
    return !!t && t.driverId === driverId;
  }
  async findActiveTrip(tripId: string, driverId: string) {
    this.calls.findActiveTrip++;
    const t = this.activeTrips.get(tripId);
    return t && t.driverId === driverId ? { tripId, riderId: t.riderId, status: t.status } : null;
  }
  async loadDriverDuty(captainId: string) {
    this.calls.loadDuty++;
    const d = this.drivers.get(captainId);
    return { exists: !!d, online: !!d?.online };
  }
  async getUserRole(captainId: string) {
    this.calls.role++;
    return this.roles.get(captainId) ?? null;
  }
  async setDuty(captainId: string, online: boolean, lat: number, lng: number) {
    this.calls.setDuty++;
    if (!this.drivers.has(captainId)) return null;
    this.drivers.set(captainId, { online });
    return { driverId: captainId, online, lastLocation: { lat, lng } };
  }
  async markOffline(ids: string[]) {
    this.calls.markOffline++;
    let n = 0;
    for (const id of ids) {
      const d = this.drivers.get(id);
      if (d?.online) {
        d.online = false;
        n++;
      }
    }
    return n;
  }
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
