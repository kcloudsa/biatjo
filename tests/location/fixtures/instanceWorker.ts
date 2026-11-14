/**
 * A separate Node.js process running its own LocationService against the
 * shared Redis (one "backend instance"). Driven over IPC by
 * tests/location/multiInstance.test.ts and the load benchmark.
 */
import Redis from 'ioredis';
import { LocationService, type CaptainSession } from '../../../src/location/LocationService';
import { LocationMetrics } from '../../../src/location/metrics';
import { storeOptionsFrom } from '../../../src/location/runtime';
import { RedisLocationStore } from '../../../src/location/store/RedisLocationStore';
import { loadLocationConfig } from '../../../src/location/config';
import type { LocationSink } from '../../../src/location/sink';

const { REDIS_URL = 'redis://127.0.0.1:6379/15', PREFIX = 'test:mi:', INSTANCE = 'x' } = process.env;

const noopSink: LocationSink = {
  writeDriverSnapshots: async () => undefined,
  writeTripPoint: async () => true,
  findActiveTrip: async () => null,
  loadDriverDuty: async () => ({ exists: true, online: false }),
  getUserRole: async () => 'driver',
  setDuty: async (id, online) => ({ driverId: id, online }),
  markOffline: async (ids) => ids.length,
};

const config = loadLocationConfig({}, { keyPrefix: PREFIX, ratePerSec: 0, persistIntervalMs: 0, sweepIntervalMs: 0 });
const redis = new Redis(REDIS_URL, { enableAutoPipelining: true, maxRetriesPerRequest: 1 });
const store = new RedisLocationStore(redis, storeOptionsFrom(config), PREFIX, true);
const service = new LocationService({
  store,
  sink: noopSink,
  config,
  metrics: new LocationMetrics(),
  emitter: { toRoom: () => undefined, toAll: () => undefined },
});
const session = (id: string, sid = 's1'): CaptainSession => ({
  captainId: id,
  sessionId: `${INSTANCE}:${sid}`,
  isConnected: () => true,
});

type Msg = { id: number; cmd: string; args: any };

process.on('message', async (m: Msg) => {
  try {
    let result: unknown;
    switch (m.cmd) {
      case 'online':
        for (const d of m.args.drivers) await service.setDuty(session(d.id), true, { lat: d.lat, lng: d.lng }, 'driver');
        result = m.args.drivers.length;
        break;
      case 'ingest':
        result = await Promise.all(
          m.args.fixes.map((f: any) => service.ingest(session(f.id, f.sid), { lat: f.lat, lng: f.lng, ts: f.ts, seq: f.seq })),
        );
        break;
      case 'search':
        result = await service.findNearby(m.args);
        break;
      case 'endSession':
        result = await store.endSession(m.args.id, `${INSTANCE}:${m.args.sid}`, Date.now());
        break;
      case 'sweep':
        result = await store.sweep(m.args.now);
        break;
      case 'exit':
        await store.close();
        process.send?.({ id: m.id, result: 'bye' });
        process.exit(0);
    }
    process.send?.({ id: m.id, result });
  } catch (err) {
    process.send?.({ id: m.id, error: String(err) });
  }
});

process.send?.({ id: 0, result: 'ready' });
