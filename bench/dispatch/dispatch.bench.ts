/**
 * Per-order cost of trip distribution: legacy vs H3, in process, on real
 * MongoDB and Redis with 2,000 online captains.
 *
 *   npx ts-node --transpile-only bench/dispatch/dispatch.bench.ts
 *   env: BENCH_ALLOW_DESTRUCTIVE=true; local byatjo_bench_* MongoDB and a
 *        disposable Redis db (default db 12). Only this run's Redis prefix is deleted.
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
import { H3IndexMigration } from '../../src/location/h3IndexMigration';
import { cellFor, haversineM } from '../../src/location/geo';
import { LocationService } from '../../src/location/LocationService';
import { LocationMetrics } from '../../src/location/metrics';
import { storeOptionsFrom } from '../../src/location/runtime';
import { RedisLocationStore } from '../../src/location/store/RedisLocationStore';
import { safeRedisError } from '../../src/location/redisUrl';
import { Driver } from '../../src/models/DriverModel';
import { Trip } from '../../src/models/TripModel';
import { assertDisposableMongo, assertDisposableRedis, deleteRedisPrefix, safeDropDatabase, uniqueBenchPrefix } from '../../tests/support/safety';

const DB = process.env.BENCH_DB_URI || `mongodb://127.0.0.1:27017/byatjo_bench_dispatch_${process.pid}`;
const REDIS = process.env.BENCH_REDIS_URL || 'redis://127.0.0.1:6379/12';
const N = 2000;
const ORDERS = Number(process.env.ORDERS || 200);
const C: [number, number] = [32.88, 13.19];
assertDisposableMongo(DB);
assertDisposableRedis(REDIS);

const PREFIX = uniqueBenchPrefix('dispatch');
let redisClient: Redis | null = null;
let mongoConnected = false;

const rng = (seed: number) => () => {
  let t = (seed += 0x6d2b79f5);
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const off = (lat: number, lng: number, n: number, e: number): [number, number] => [lat + n / 111_320, lng + e / (111_320 * Math.cos((lat * Math.PI) / 180))];
const gauss = (r: () => number) => Math.sqrt(-2 * Math.log(r() || 1e-9)) * Math.cos(2 * Math.PI * r());
const totalCommands = async (redis: Redis) => {
  const match = /total_commands_processed:(\d+)/.exec(await redis.info('stats'));
  if (!match) throw new Error('Redis INFO stats omitted total_commands_processed');
  return Number(match[1]);
};
const pct = (xs: number[], p: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return Math.round(s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))] * 100) / 100;
};

let mongoOps = 0;

(async () => {
  try {
  await mongoose.connect(DB);
  mongoConnected = true;
  await safeDropDatabase(mongoose.connection, DB, 'bench');
  await Promise.all([Driver.init(), Trip.init()]);
  mongoose.set('debug', () => {
    mongoOps++;
  });
  const redis = (redisClient = new Redis(REDIS, { enableAutoPipelining: true }));

  const locationPrefix = `${PREFIX}loc:`;
  const indexWriterId = `bench-${process.pid}`;
  const locCfg = loadLocationConfig({}, {
    keyPrefix: locationPrefix,
    indexWriteCoarseResolution: 6,
    indexWriterId,
    searchCoarseResolution: 6,
  });
  const locStore = new RedisLocationStore(redis, storeOptionsFrom(locCfg), locationPrefix, false);
  const migration = new H3IndexMigration(redis, { prefix: locationPrefix, staleAfterMs: locCfg.staleAfterMs });
  await migration.initialize();
  await migration.start(6, [indexWriterId]);
  await locStore.heartbeatIndexWriter(600_000);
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
  let migrationState = await migration.backfill(250);
  while (!migrationState.backfillDone) migrationState = await migration.backfill(250);
  await migration.verify();
  await migration.close();
  // 10% of the captains are busy (active trips)
  await Trip.collection.insertMany(
    drivers.slice(0, 200).map((d) => ({ riderId: 'x', driverId: d.driverId, status: 'running', pickup: { lat: 0, lng: 0 }, dropoff: { lat: 0, lng: 0 } })),
  );

  const pr = rng(99);
  const urbanPickups = Array.from({ length: ORDERS }, () => off(...C, gauss(pr) * 3000, gauss(pr) * 3000));
  const sparsePickups = Array.from({ length: ORDERS }, () => off(...C, 45_000, 0)); // ~45 km out: sparse area
  const refreshLocations = async () => {
    const ts = Date.now();
    await Promise.all(
      drivers.map((driver) =>
        locStore.setOnline({
          captainId: driver.driverId,
          lat: driver.lat,
          lng: driver.lng,
          cell: cellFor(driver.lat, driver.lng, locCfg.h3Resolution),
          ts,
          seq: null,
          serverReceivedAt: ts,
          sessionId: 'b:1',
        }),
      ),
    );
  };

  const run = async (strategy: 'legacy' | 'h3', label: string, pickup: (i: number) => [number, number]) => {
    await refreshLocations();
    const metrics = new DispatchMetrics();
    const notifications: { event: string; payload: any; rooms: string | string[] }[] = [];
    const eligibility = new MongoDispatchEligibility();
    const config = loadDispatchConfig({}, { strategy, offerTimeoutMs: 60_000, keyPrefix: `${PREFIX}dsp:${label}:` });
    const d = new Dispatcher({
      config,
      metrics,
      emitter: { emit: (rooms, event, payload) => notifications.push({ event, payload, rooms }), localRoomSize: () => N },
      store: new RedisDispatchStore(redis, config.keyPrefix),
      eligibility,
      location: { service, store: locStore } as any,
    });
    const lat: number[] = [];
    const ops: number[] = [];
    let redisCommands = 0;
    const cpu0 = process.cpuUsage();
    global.gc?.();
    const heap0 = process.memoryUsage().heapUsed;
    const rss0 = process.memoryUsage().rss;
    let recallMatches = 0;
    let recallCandidates = 0;
    let incorrectNoDrivers = 0;
    for (let i = 0; i < ORDERS; i++) {
      const [plat, plng] = pickup(i);
      const trip: DispatchTrip = { _id: new mongoose.Types.ObjectId(), riderId: `r${i}`, pickup: { lat: plat, lng: plng }, dropoff: { lat: plat, lng: plng }, status: 'requested', fare: 10 };
      const m0 = mongoOps;
      const commandStart = await totalCommands(redis);
      const t0 = process.hrtime.bigint();
      const result = await d.onTripRequested(trip) as any;
      lat.push(Number(process.hrtime.bigint() - t0) / 1e6);
      redisCommands += (await totalCommands(redis)) - commandStart - 1; // exclude the command-counter INFO call
      ops.push(mongoOps - m0);
      const radiusM = (result.searchRadiusKm ?? config.maxRadiusM / 1000) * 1000;
      const eligible = drivers.filter((driver, index) => strategy === 'legacy' || index >= 200);
      const expected = eligible
        .map((driver) => ({ id: driver.driverId, distance: haversineM(plat, plng, driver.lat, driver.lng) }))
        .filter((driver) => driver.distance <= radiusM)
        .sort((a, b) => a.distance - b.distance)
        .slice(0, strategy === 'h3' ? config.batchSize : config.searchLimit);
      const offered = notifications
        .filter((event) => event.event === 'trip:new' && event.payload?.tripId === String(trip._id))
        .flatMap((event) => {
          return Array.isArray(event.rooms) ? event.rooms : [event.rooms];
        });
      const actual = new Set(
        strategy === 'h3'
          ? offered.map((id) => String(id).replace(/^user:/, ''))
          : (result.nearbyDrivers || []).map((driver: any) => driver.driverId),
      );
      recallMatches += expected.filter((driver) => actual.has(driver.id)).length;
      recallCandidates += expected.length;
      const noDrivers = notifications.some((event) => event.event === 'trip:no_drivers' && event.payload?.tripId === String(trip._id));
      if (noDrivers && eligible.some((driver) => haversineM(plat, plng, driver.lat, driver.lng) <= config.maxRadiusM)) incorrectNoDrivers++;
      await d.onTripClosed(String(trip._id)); // free the offered captains for the next order (not measured)
    }
    const cpu = process.cpuUsage(cpu0);
    global.gc?.();
    const snap = metrics.snapshot();
    d.stop();
    const cells = snap.counters.searchFineCells + snap.counters.searchCoarseCells;
    return {
      strategy,
      scenario: label,
      orders: ORDERS,
      mongoOpsPerOrder: { avg: Math.round((ops.reduce((a, b) => a + b, 0) / ORDERS) * 10) / 10, max: Math.max(...ops) },
      dispatchMs: snap.dispatchMs,
      searchMs: strategy === 'h3' ? snap.searchMs : null,
      h3CellsExaminedPerOrder: Math.round((cells / ORDERS) * 100) / 100,
      candidateRecall: recallCandidates ? Math.round((recallMatches / recallCandidates) * 10_000) / 100 : null,
      incorrectNoDriverOutcomes: incorrectNoDrivers,
      incompleteSearchOutcomes: snap.counters.searchIncompleteResults,
      filterMs: strategy === 'h3' ? snap.filterMs : null,
      socketDeliveriesPerOrder: Math.round(snap.counters.messages / ORDERS),
      offersPerOrder: strategy === 'h3' ? Math.round((snap.counters.offers / ORDERS) * 10) / 10 : null,
      noDriverOutcomes: snap.counters.noDrivers,
      redisCommandsPerOrder: Math.round(redisCommands / ORDERS),
      cpuMsPerOrder: Math.round(((cpu.user + cpu.system) / 1000 / ORDERS) * 100) / 100,
      heapDeltaMb: Math.round(((process.memoryUsage().heapUsed - heap0) / 1048576) * 10) / 10,
      rssDeltaMb: Math.round(((process.memoryUsage().rss - rss0) / 1048576) * 10) / 10,
    };
  };

  const runConcurrent = async (strategy: 'legacy' | 'h3', count: 20 | 100) => {
    await refreshLocations();
    const label = `${strategy}-simultaneous-${count}`;
    const metrics = new DispatchMetrics();
    const notifications: { event: string; payload: any; rooms: string | string[] }[] = [];
    const config = loadDispatchConfig({}, { strategy, offerTimeoutMs: 60_000, keyPrefix: `${PREFIX}dsp:${label}:` });
    const store = new RedisDispatchStore(redis, config.keyPrefix);
    const d = new Dispatcher({
      config,
      metrics,
      emitter: { emit: (rooms, event, payload) => notifications.push({ event, payload, rooms }), localRoomSize: () => N },
      store,
      eligibility: new MongoDispatchEligibility(),
      location: { service, store: locStore } as any,
    });
    const trips = Array.from({ length: count }, (_, i) => {
      const [lat, lng] = urbanPickups[i % urbanPickups.length];
      return { _id: new mongoose.Types.ObjectId(), riderId: `parallel-r${i}`, pickup: { lat, lng }, dropoff: { lat, lng }, status: 'requested', fare: 10 } as DispatchTrip;
    });
    const before = await totalCommands(redis);
    const cpu0 = process.cpuUsage();
    global.gc?.();
    const heap0 = process.memoryUsage().heapUsed;
    const rss0 = process.memoryUsage().rss;
    const durations = await Promise.all(
      trips.map(async (trip) => {
        const t0 = process.hrtime.bigint();
        await d.onTripRequested(trip);
        return Number(process.hrtime.bigint() - t0) / 1e6;
      }),
    );
    const cpu = process.cpuUsage(cpu0);
    const after = await totalCommands(redis);
    const snapshot = metrics.snapshot();
    const cells = snapshot.counters.searchFineCells + snapshot.counters.searchCoarseCells;
    const offers = notifications.filter((event) => event.event === 'trip:new' && event.payload?.tripId);
    const offeredIds = [...new Set(offers.flatMap((event) => (Array.isArray(event.rooms) ? event.rooms : [event.rooms]).map((room) => room.replace(/^user:/, ''))))];
    const counts = strategy === 'h3' ? await store.openOfferCounts(offeredIds, Date.now()) : new Map<string, number>();
    const noDriverTrips = new Set(notifications.filter((event) => event.event === 'trip:no_drivers').map((event) => event.payload?.tripId));
    const eligible = drivers.slice(200);
    const incorrectNoDrivers = trips.filter((trip) =>
      noDriverTrips.has(String(trip._id)) &&
      eligible.some((driver) => haversineM(trip.pickup.lat, trip.pickup.lng, driver.lat, driver.lng) <= config.maxRadiusM),
    ).length;
    const result = {
      strategy,
      scenario: label,
      simultaneousOrders: count,
      dispatchMs: { p50: pct(durations, 50), p95: pct(durations, 95), p99: pct(durations, 99) },
      searchMs: strategy === 'h3' ? snapshot.searchMs : null,
      h3CellsExaminedPerOrder: Math.round((cells / count) * 100) / 100,
      redisCommandsPerOrder: Math.round((after - before - 1) / count),
      offers: snapshot.counters.offers,
      uniqueCaptainsOffered: strategy === 'h3' ? offeredIds.length : null,
      maximumOpenOffersPerCaptain: Math.max(0, ...counts.values()),
      captainCapViolations: [...counts.values()].filter((n) => n > config.maxOffersPerCaptain).length,
      noDriverOutcomes: snapshot.counters.noDrivers,
      incorrectNoDriverOutcomes: incorrectNoDrivers,
      incompleteSearchOutcomes: snapshot.counters.searchIncompleteResults,
      cpuMsPerOrder: Math.round(((cpu.user + cpu.system) / 1000 / count) * 100) / 100,
      heapDeltaMb: Math.round(((process.memoryUsage().heapUsed - heap0) / 1048576) * 10) / 10,
      rssDeltaMb: Math.round(((process.memoryUsage().rss - rss0) / 1048576) * 10) / 10,
    };
    for (const trip of trips) await d.onTripClosed(String(trip._id));
    d.stop();
    return result;
  };

  const results = [];
  for (const s of ['legacy', 'h3'] as const) results.push(await run(s, `${s}-urban`, (i) => urbanPickups[i]));
  for (const s of ['legacy', 'h3'] as const) results.push(await run(s, `${s}-sparse`, (i) => sparsePickups[i]));
  for (const n of [20, 100] as const) {
    results.push(await runConcurrent('legacy', n));
    results.push(await runConcurrent('h3', n));
  }
  for (const res of results) console.log(JSON.stringify(res)); // eslint-disable-line no-console
  if (process.env.BENCH_OUT) require('fs').writeFileSync(process.env.BENCH_OUT, JSON.stringify(results, null, 2));
  mongoose.set('debug', false);
  await safeDropDatabase(mongoose.connection, DB, 'bench');
  await mongoose.disconnect();
  mongoConnected = false;
  await deleteRedisPrefix(redis, PREFIX);
  redis.disconnect();
  redisClient = null;
  } finally {
    mongoose.set('debug', false);
    if (redisClient) {
      await deleteRedisPrefix(redisClient, PREFIX);
      redisClient.disconnect();
      redisClient = null;
    }
    if (mongoConnected) {
      await safeDropDatabase(mongoose.connection, DB, 'bench');
      await mongoose.disconnect();
      mongoConnected = false;
    }
  }
})().catch((e) => {
  console.error(safeRedisError(e)); // eslint-disable-line no-console
  process.exit(1);
});
