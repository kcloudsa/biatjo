/**
 * Per-order cost of trip distribution: legacy vs H3, in process, on real
 * MongoDB and Redis with 2,000 online captains.
 *
 *   npx ts-node --transpile-only bench/dispatch/dispatch.bench.ts
 *   env: BENCH_DB_URI (dropped), BENCH_REDIS_URL (db flushed, default db 12), ORDERS=200
 *
 * Measures per order: MongoDB operations (mongoose debug hook), Redis
 * commands (INFO total_commands_processed), dispatch latency (request →
 * offers emitted), H3 lookup and filter latency, Socket.IO deliveries
 * (legacy: every socket in drivers:online), CPU time and heap.
 */
import Redis from 'ioredis';
import mongoose from 'mongoose';
import { loadDispatchConfig } from '../../src/dispatch/config';
import { DispatchMetrics, Dispatcher, type DispatchTrip } from '../../src/dispatch/Dispatcher';
import { MongoDispatchEligibility } from '../../src/dispatch/eligibility';
import { RedisDispatchStore } from '../../src/dispatch/store';
import { loadLocationConfig } from '../../src/location/config';
import { cellFor } from '../../src/location/geo';
import { LocationService } from '../../src/location/LocationService';
import { LocationMetrics } from '../../src/location/metrics';
import { storeOptionsFrom } from '../../src/location/runtime';
import { RedisLocationStore } from '../../src/location/store/RedisLocationStore';
import { Driver } from '../../src/models/DriverModel';
import { Trip } from '../../src/models/TripModel';

const DB = process.env.BENCH_DB_URI || 'mongodb://127.0.0.1:27017/byatjo_bench_dispatch';
const REDIS = process.env.BENCH_REDIS_URL || 'redis://127.0.0.1:6379/12';
const N = 2000;
const ORDERS = Number(process.env.ORDERS || 200);
const C: [number, number] = [32.88, 13.19];

const rng = (seed: number) => () => {
  let t = (seed += 0x6d2b79f5);
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const off = (lat: number, lng: number, n: number, e: number): [number, number] => [lat + n / 111_320, lng + e / (111_320 * Math.cos((lat * Math.PI) / 180))];
const gauss = (r: () => number) => Math.sqrt(-2 * Math.log(r() || 1e-9)) * Math.cos(2 * Math.PI * r());
const pct = (xs: number[], p: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return Math.round(s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))] * 100) / 100;
};

let mongoOps = 0;

(async () => {
  await mongoose.connect(DB);
  await mongoose.connection.dropDatabase();
  await Promise.all([Driver.init(), Trip.init()]);
  mongoose.set('debug', () => {
    mongoOps++;
  });
  const redis = new Redis(REDIS, { enableAutoPipelining: true });
  await redis.flushdb();

  const locCfg = loadLocationConfig({}, { keyPrefix: 'bl:' });
  const locStore = new RedisLocationStore(redis, storeOptionsFrom(locCfg), 'bl:', false);
  const service = new LocationService({
    store: locStore,
    sink: { writeDriverSnapshots: async () => undefined } as any,
    config: locCfg,
    metrics: new LocationMetrics(),
    emitter: { toRoom: () => undefined, toAll: () => undefined },
  });

  // 2,000 captains, urban spread (σ ≈ 4 km), in MongoDB (legacy) and the H3 index (h3)
  const r = rng(7);
  const now = Date.now();
  const drivers = Array.from({ length: N }, (_, i) => {
    const [lat, lng] = off(...C, gauss(r) * 4000, gauss(r) * 4000);
    return { driverId: `d${i}`, lat, lng };
  });
  await Driver.collection.insertMany(
    drivers.map((d) => ({
      driverId: d.driverId,
      online: true,
      lastLocation: { lat: d.lat, lng: d.lng, updatedAt: new Date(now) },
      location: { type: 'Point', coordinates: [d.lng, d.lat] },
    })),
  );
  await Promise.all(
    drivers.map((d) =>
      locStore.setOnline({ captainId: d.driverId, lat: d.lat, lng: d.lng, cell: cellFor(d.lat, d.lng, locCfg.h3Resolution), ts: now, seq: null, serverReceivedAt: now, sessionId: 'b:1' }),
    ),
  );
  // 10% of the captains are busy (active trips)
  await Trip.collection.insertMany(
    drivers.slice(0, 200).map((d) => ({ riderId: 'x', driverId: d.driverId, status: 'running', pickup: { lat: 0, lng: 0 }, dropoff: { lat: 0, lng: 0 } })),
  );

  const run = async (strategy: 'legacy' | 'h3', label: string, pickup: (i: number) => [number, number]) => {
    const metrics = new DispatchMetrics();
    const sent = { messages: 0 };
    const eligibility = new MongoDispatchEligibility();
    const d = new Dispatcher({
      config: loadDispatchConfig({}, { strategy, offerTimeoutMs: 60_000, keyPrefix: `bd:${label}:` }),
      metrics,
      emitter: { emit: () => undefined, localRoomSize: () => N },
      store: new RedisDispatchStore(redis, `bd:${label}:`),
      eligibility,
      location: { service, store: locStore } as any,
    });
    const lat: number[] = [];
    const ops: number[] = [];
    const info0 = Number(/total_commands_processed:(\d+)/.exec(await redis.info('stats'))![1]);
    const cpu0 = process.cpuUsage();
    global.gc?.();
    const heap0 = process.memoryUsage().heapUsed;
    for (let i = 0; i < ORDERS; i++) {
      const [plat, plng] = pickup(i);
      const trip: DispatchTrip = { _id: new mongoose.Types.ObjectId(), riderId: `r${i}`, pickup: { lat: plat, lng: plng }, dropoff: { lat: plat, lng: plng }, status: 'requested', fare: 10 };
      const m0 = mongoOps;
      const t0 = process.hrtime.bigint();
      await d.onTripRequested(trip);
      lat.push(Number(process.hrtime.bigint() - t0) / 1e6);
      ops.push(mongoOps - m0);
      await d.onTripClosed(String(trip._id)); // free the offered captains for the next order (not measured)
    }
    const cpu = process.cpuUsage(cpu0);
    const info1 = Number(/total_commands_processed:(\d+)/.exec(await redis.info('stats'))![1]);
    global.gc?.();
    const snap = metrics.snapshot();
    d.stop();
    return {
      strategy,
      scenario: label,
      orders: ORDERS,
      mongoOpsPerOrder: { avg: Math.round((ops.reduce((a, b) => a + b, 0) / ORDERS) * 10) / 10, max: Math.max(...ops) },
      dispatchMs: { p50: pct(lat, 50), p95: pct(lat, 95), p99: pct(lat, 99) },
      h3LookupMs: strategy === 'h3' ? snap.searchMs : null,
      filterMs: strategy === 'h3' ? snap.filterMs : null,
      socketDeliveriesPerOrder: Math.round(snap.counters.messages / ORDERS),
      offersPerOrder: strategy === 'h3' ? Math.round((snap.counters.offers / ORDERS) * 10) / 10 : null,
      redisCommandsPerOrder: Math.round((info1 - info0) / ORDERS),
      cpuMsPerOrder: Math.round(((cpu.user + cpu.system) / 1000 / ORDERS) * 100) / 100,
      heapDeltaMb: Math.round(((process.memoryUsage().heapUsed - heap0) / 1048576) * 10) / 10,
    };
  };

  const pr = rng(99);
  const city = () => off(...C, gauss(pr) * 3000, gauss(pr) * 3000);
  const remote = (): [number, number] => off(...C, 45_000, 0); // ~45 km out: sparse area
  const results = [];
  for (const s of ['legacy', 'h3'] as const) results.push(await run(s, `${s}-city`, city));
  for (const s of ['legacy', 'h3'] as const) results.push(await run(s, `${s}-sparse`, remote));
  for (const res of results) console.log(JSON.stringify(res)); // eslint-disable-line no-console
  if (process.env.BENCH_OUT) require('fs').writeFileSync(process.env.BENCH_OUT, JSON.stringify(results, null, 2));
  mongoose.set('debug', false);
  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
  await redis.flushdb();
  redis.disconnect();
})().catch((e) => {
  console.error(e); // eslint-disable-line no-console
  process.exit(1);
});
