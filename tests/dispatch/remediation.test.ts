/**
 * Dispatch remediation (docs/dispatch-performance-remediation.md):
 *  - coarse parent-cell search stays complete (brute force), bounded, never
 *    builds huge ring lists;
 *  - search budgets report complete=false instead of "no captain";
 *  - busy/reserved nearest captains no longer hide eligible captains further
 *    out (the saturation bug that produced wrong trip:no_drivers);
 *  - distribution leases: renewal, owner-only release, fenced offer writes;
 *  - coarse memberships and offer/lease state are consistent in both stores.
 */
import type Redis from 'ioredis';
import { cellToLatLng, cellToParent, getPentagons, latLngToCell } from 'h3-js';
import { loadDispatchConfig, type DispatchConfig } from '../../src/dispatch/config';
import { Dispatcher, type DispatchEmitter, type DispatchTrip } from '../../src/dispatch/Dispatcher';
import type { DispatchEligibility } from '../../src/dispatch/eligibility';
import { MemoryDispatchStore, RedisDispatchStore, type DispatchStore } from '../../src/dispatch/store';
import { haversineM, planAdaptiveSearch } from '../../src/location/geo';
import { LocationService } from '../../src/location/LocationService';
import { LocationMetrics } from '../../src/location/metrics';
import { findNearby } from '../../src/location/nearbySearch';
import { H3IndexMigration } from '../../src/location/h3IndexMigration';
import { storeOptionsFrom } from '../../src/location/runtime';
import type { LocationStore } from '../../src/location/store/LocationStore';
import { MemoryLocationStore } from '../../src/location/store/MemoryLocationStore';
import { RedisLocationStore } from '../../src/location/store/RedisLocationStore';
import type { NearbyCaptain } from '../../src/location/types';
import { deleteByPrefix, FakeSink, makeFix, offset, rng, testConfig, tryRedis, uniquePrefix } from '../location/helpers';
import { itInfra, setupAllowed } from '../support/infra';
import { assertDisposableMongo, assertDisposableRedis, safeDropDatabase } from '../support/safety';

const PICKUP: [number, number] = [32.88, 13.19];
const T0 = Date.now();

let redis: Redis | null = null;
const prefixes: string[] = [];
beforeAll(async () => {
  if (setupAllowed(['redis'])) redis = await tryRedis();
});
afterAll(async () => {
  if (redis) {
    for (const p of prefixes) await deleteByPrefix(redis, p);
    redis.disconnect();
  }
});

// ------------------------------------------------------------------ fakes

class Emitter implements DispatchEmitter {
  sent: { rooms: string[]; event: string; payload: any }[] = [];
  emit(rooms: string | string[], event: string, payload: unknown) {
    this.sent.push({ rooms: Array.isArray(rooms) ? rooms : [rooms], event, payload });
  }
  localRoomSize() {
    return 0;
  }
  to(event: string) {
    return this.sent.filter((s) => s.event === event).flatMap((s) => s.rooms.map((r) => r.replace(/^user:/, '')));
  }
}

class Eligibility implements DispatchEligibility {
  busy = new Set<string>();
  snapshots: NearbyCaptain[] | null = []; // null = MongoDB fallback fails too
  async busyCaptains(ids: string[]) {
    return new Set(ids.filter((i) => this.busy.has(i)));
  }
  async vehicleMatches(ids: string[]) {
    return new Set(ids);
  }
  async tripOpen() {
    return true;
  }
  async openTrips() {
    return [];
  }
  async nearbyFromSnapshots(lat: number, lng: number, radiusM: number, limit: number, _age: number, exclude: string[] = []) {
    if (!this.snapshots) throw new Error('mongo down');
    return this.snapshots
      .filter((s) => !exclude.includes(s.captainId))
      .map((s) => ({ ...s, distanceM: haversineM(lat, lng, s.lat, s.lng) }))
      .filter((s) => s.distanceM <= radiusM)
      .sort((a, b) => a.distanceM - b.distanceM)
      .slice(0, limit);
  }
}

let seq = 0;
const trip = (): DispatchTrip => ({
  _id: `rt${++seq}`,
  riderId: 'rider',
  pickup: { lat: PICKUP[0], lng: PICKUP[1] },
  dropoff: { lat: PICKUP[0] + 0.05, lng: PICKUP[1] },
  status: 'requested',
  fare: 10,
});

const setup = (over: Partial<DispatchConfig> = {}, store: DispatchStore = new MemoryDispatchStore()) => {
  const locCfg = testConfig({ ratePerSec: 0 });
  const locStore = new MemoryLocationStore(storeOptionsFrom(locCfg));
  const service = new LocationService({
    store: locStore,
    sink: new FakeSink(),
    config: locCfg,
    metrics: new LocationMetrics(),
    emitter: { toRoom: () => undefined, toAll: () => undefined },
  });
  const config = loadDispatchConfig({}, { strategy: 'h3', offerTimeoutMs: 10_000, initialRadiusM: 2_000, maxRadiusM: 16_000, ...over });
  const emitter = new Emitter();
  const eligibility = new Eligibility();
  const dispatcher = new Dispatcher({ config, emitter, store, eligibility, location: { service, store: locStore } as any });
  const place = (id: string, lat: number, lng: number) => locStore.setOnline(makeFix(id, lat, lng, Date.now(), {}, locCfg.h3Resolution));
  return { dispatcher, emitter, eligibility, locStore, service, config, place };
};

// ------------------------------------------------------------------ H3 planning

describe('adaptive (fine + coarse) search plan', () => {
  const coarseCover = (lat: number, lng: number, coarseRes: number, radiusM: number) => {
    const fine = new Set<string>();
    const coarse = new Set<string>();
    for (const step of planAdaptiveSearch(lat, lng, 9, coarseRes, 3_000, radiusM, 2_500)) {
      for (const c of step.newCells) (step.level === 'fine' ? fine : coarse).add(c);
    }
    return { fine, coarse };
  };

  for (const coarseRes of [5, 6, 7]) {
    it(`res-${coarseRes} cover contains every point within 50 km (brute force, incl. pentagon / high latitude)`, () => {
      const places: [number, number][] = [PICKUP, [59.91, 10.75], [0.0001, 0.0001], cellToLatLng(getPentagons(coarseRes)[2]) as [number, number]];
      const r = rng(coarseRes);
      for (const [lat, lng] of places) {
        const { coarse } = coarseCover(lat, lng, coarseRes, 50_000);
        expect(coarse.size).toBeGreaterThan(0);
        for (let i = 0; i < 1500; i++) {
          const d = 50_000 * Math.sqrt(0.5 + 0.5 * r()) * 0.999;
          const a = r() * 2 * Math.PI;
          const [pLat, pLng] = offset(lat, lng, d * Math.cos(a), d * Math.sin(a));
          if (haversineM(lat, lng, pLat, pLng) > 50_000) continue;
          const parent = cellToParent(latLngToCell(pLat, pLng, 9), coarseRes);
          if (!coarse.has(parent)) throw new Error(`miss res=${coarseRes} at ${lat},${lng} → ${pLat},${pLng}`);
        }
      }
    });
  }

  it('small radii stay on the fine index (urban searches unchanged)', () => {
    const { fine, coarse } = coarseCover(...PICKUP, 6, 3_000);
    expect(coarse.size).toBe(0);
    expect(fine.size).toBe(547);
  });

  it('a 50 km plan is bounded: ≤ 2,500 fine + ~500 coarse cells instead of ~112k fine cells', () => {
    const { fine, coarse } = coarseCover(...PICKUP, 6, 50_000);
    expect(fine.size).toBeLessThanOrEqual(2_500);
    expect(coarse.size).toBeLessThan(1_000);
  });

  it('a step over maxCells is refused before any ring list is built (coarse index off)', () => {
    const t0 = Date.now();
    const steps = [...planAdaptiveSearch(...PICKUP, 9, 0, 3_000, 50_000, 2_500, 20_000)];
    expect(steps.at(-1)).toMatchObject({ overBudget: true, newCells: [] });
    expect(steps.reduce((n, s) => n + s.newCells.length, 0)).toBeLessThanOrEqual(20_000);
    expect(Date.now() - t0).toBeLessThan(500);
  });
});

// ------------------------------------------------------------------ findNearby budgets

describe('findNearby budgets and correctness', () => {
  const populate = async (store: LocationStore) => {
    const r = rng(11);
    const pts: { id: string; lat: number; lng: number }[] = [];
    for (let i = 0; i < 300; i++) {
      const g = () => Math.sqrt(-2 * Math.log(r() || 1e-9)) * Math.cos(2 * Math.PI * r());
      const [lat, lng] = offset(...PICKUP, g() * 4000, g() * 4000);
      pts.push({ id: `c${i}`, lat, lng });
      await store.setOnline(makeFix(`c${i}`, lat, lng, T0));
    }
    return pts;
  };
  const opts = (over: object = {}) => ({ h3Resolution: 9, staleAfterMs: 60_000, now: T0, coarseResolution: 6, fineCellBudget: 2_500, ...over });

  it('sparse pickup 45 km out: coarse search equals brute force and is complete', async () => {
    const store = new MemoryLocationStore(storeOptionsFrom(testConfig({ indexWriteCoarseResolution: 6 })));
    const pts = await populate(store);
    const q = offset(...PICKUP, 45_000, 0);
    const res = await findNearby(store, { lat: q[0], lng: q[1], radiusM: 50_000, initialRadiusM: 3_000, limit: 20, availableOnly: false }, opts());
    const brute = pts
      .map((p) => ({ id: p.id, d: haversineM(q[0], q[1], p.lat, p.lng) }))
      .filter((p) => p.d <= 50_000)
      .sort((a, b) => a.d - b.d)
      .slice(0, 20)
      .map((p) => p.id);
    expect(res.complete).toBe(true);
    expect(res.captains.map((c) => c.captainId)).toEqual(brute);
    expect(res.stats.coarseCells).toBeGreaterThan(0);
    expect(res.cellsQueried).toBeLessThan(5_000);
  });

  it('a cell budget stops the search with complete=false (never an unqualified empty result)', async () => {
    const store = new MemoryLocationStore(storeOptionsFrom(testConfig({ indexWriteCoarseResolution: 6 })));
    await populate(store);
    const q = offset(...PICKUP, 45_000, 0);
    const res = await findNearby(store, { lat: q[0], lng: q[1], radiusM: 50_000, initialRadiusM: 3_000, limit: 20, availableOnly: false }, opts({ maxCells: 600 }));
    expect(res.complete).toBe(false);
    expect(res.truncatedReason).toBe('cell_budget');
    expect(res.searchedRadiusM).toBeLessThan(50_000);
  });

  it('a time budget stops between steps with complete=false', async () => {
    const store = new MemoryLocationStore(storeOptionsFrom(testConfig()));
    await populate(store);
    const slow: LocationStore = Object.create(store);
    slow.readCells = async (...a: Parameters<LocationStore['readCells']>) => {
      await new Promise((r) => setTimeout(r, 40));
      return store.readCells(...a);
    };
    const q = offset(...PICKUP, 45_000, 0);
    const res = await findNearby(slow, { lat: q[0], lng: q[1], radiusM: 50_000, initialRadiusM: 3_000, limit: 20, availableOnly: false }, opts({ timeoutMs: 50 }));
    expect(res.complete).toBe(false);
    expect(res.truncatedReason).toBe('time_budget');
  });

  it('excluded captains do not count towards the limit', async () => {
    const store = new MemoryLocationStore(storeOptionsFrom(testConfig()));
    await populate(store);
    const all = await findNearby(store, { lat: PICKUP[0], lng: PICKUP[1], radiusM: 10_000, limit: 10, availableOnly: false }, opts());
    const exclude = new Set(all.captains.slice(0, 5).map((c) => c.captainId));
    const next = await findNearby(store, { lat: PICKUP[0], lng: PICKUP[1], radiusM: 10_000, limit: 10, availableOnly: false, exclude }, opts());
    expect(next.captains).toHaveLength(10);
    for (const c of next.captains) expect(exclude.has(c.captainId)).toBe(false);
  });
});

// ------------------------------------------------------------------ coarse index maintenance

type CoarseFixture = {
  store: LocationStore;
  prepare(): Promise<string>;
  close(): Promise<void>;
};

describe.each([
  ['memory', (): CoarseFixture => {
    const store = new MemoryLocationStore(storeOptionsFrom(testConfig({ indexWriteCoarseResolution: 6 })));
    return { store, prepare: async () => 'memory', close: async () => undefined };
  }],
  [
    'redis',
    (): CoarseFixture => {
      const p = uniquePrefix('coarse');
      prefixes.push(p);
      const writerId = 'coarse-test-writer';
      const config = testConfig({ indexWriteCoarseResolution: 6, indexWriterId: writerId });
      const store = new RedisLocationStore(redis!, storeOptionsFrom(config, writerId), p, false);
      const migration = new H3IndexMigration(redis!, { prefix: p, staleAfterMs: config.staleAfterMs });
      return {
        store,
        prepare: async () => {
          await migration.initialize();
          await migration.start(6, [writerId]);
          await store.heartbeatIndexWriter(10_000);
          let state = await migration.backfill(100);
          while (!state.backfillDone) state = await migration.backfill(100);
          await migration.verify();
          return (await migration.status()).generation!;
        },
        close: async () => {
          await migration.close();
          await store.close();
        },
      };
    },
  ],
] as [string, () => CoarseFixture][])('%s store: coarse parent-cell index', (name, factory) => {
  const run = (title: string, fn: (s: LocationStore, generation: string) => Promise<void>) =>
    itInfra(name === 'redis' ? ['redis'] : [], title, async () => {
      const fixture = factory();
      const generation = await fixture.prepare();
      try {
        await fn(fixture.store, generation);
      } finally {
        await fixture.close();
      }
    });
  const inCoarse = async (s: LocationStore, cell: string, generation: string) =>
    (await s.readCells([cell], 0, false, 'coarse', generation)).candidates.map((c) => c.captainId);
  const parentOf = (lat: number, lng: number) => cellToParent(latLngToCell(lat, lng, 9), 6);

  run('membership follows moves, offline, last-session end and stale sweep', async (s, generation) => {
    const a = PICKUP;
    const b = offset(...PICKUP, 80_000, 0); // different res-6 cell
    await s.setOnline(makeFix('k1', ...a, T0));
    expect(await inCoarse(s, parentOf(...a), generation)).toEqual(['k1']);
    for (let i = 1; i <= 3; i++) await s.update(makeFix('k1', ...b, T0 + i * 1000)); // implausible jump accepted on the 3rd fix
    expect(await inCoarse(s, parentOf(...a), generation)).toEqual([]);
    expect(await inCoarse(s, parentOf(...b), generation)).toEqual(['k1']);
    await s.setOffline('k1');
    expect(await inCoarse(s, parentOf(...b), generation)).toEqual([]);

    await s.setOnline(makeFix('k2', ...a, T0, { sessionId: 'i:x' }));
    await s.endSession('k2', 'i:x', T0 + 10);
    expect(await inCoarse(s, parentOf(...a), generation)).toEqual([]);

    await s.setOnline(makeFix('k3', ...a, T0 - 60_000));
    await s.sweep(T0);
    expect(await inCoarse(s, parentOf(...a), generation)).toEqual([]);
  });
});

// ------------------------------------------------------------------ dispatcher correctness

describe('dispatcher: saturation and incomplete searches', () => {
  it('busy nearest captains no longer hide an eligible captain further out (was a wrong trip:no_drivers)', async () => {
    const ctx = setup({ searchLimit: 10, maxCandidateScan: 500, maxWaves: 1 });
    for (let i = 0; i < 60; i++) {
      await ctx.place(`busy${i}`, ...offset(...PICKUP, 10 + i * 4, 0));
      ctx.eligibility.busy.add(`busy${i}`);
    }
    await ctx.place('free', ...offset(...PICKUP, 1_500, 0));
    await ctx.dispatcher.onTripRequested(trip());
    expect(ctx.emitter.to('trip:new')).toEqual(['free']);
    expect(ctx.emitter.to('trip:no_drivers')).toEqual([]);
    expect(ctx.dispatcher.metrics.counters.saturatedRequeries).toBeGreaterThan(0);
    ctx.dispatcher.stop();
  });

  it('candidate-scan budget exhausted with nobody eligible → trip:search_incomplete, not trip:no_drivers', async () => {
    const ctx = setup({ searchLimit: 10, maxCandidateScan: 20, maxWaves: 1 });
    for (let i = 0; i < 60; i++) {
      await ctx.place(`busy${i}`, ...offset(...PICKUP, 10 + i * 4, 0));
      ctx.eligibility.busy.add(`busy${i}`);
    }
    await ctx.dispatcher.onTripRequested(trip());
    expect(ctx.emitter.to('trip:no_drivers')).toEqual([]);
    expect(ctx.emitter.to('trip:search_incomplete')).toEqual(['rider']);
    expect(ctx.dispatcher.metrics.counters.candidateScanExhausted).toBe(1);
  });

  it('a truncated index search falls back to the MongoDB snapshot search', async () => {
    const ctx = setup({ maxWaves: 1 });
    ctx.service.findNearby = async () => ({ captains: [], searchedRadiusM: 3_000, cellsQueried: 0, candidatesScanned: 0, complete: false, truncatedReason: 'cell_budget', stats: { fineCells: 0, coarseCells: 0, storeCalls: 0, h3Ms: 0, storeMs: 0 } });
    const [lat, lng] = offset(...PICKUP, 5_000, 0);
    ctx.eligibility.snapshots = [{ captainId: 'snap', lat, lng, distanceM: 0, availability: 'available', lastUpdateAt: Date.now() }];
    await ctx.dispatcher.onTripRequested(trip());
    expect(ctx.emitter.to('trip:new')).toEqual(['snap']);
    expect(ctx.dispatcher.metrics.counters.incompleteSearch).toBe(1);
    ctx.dispatcher.stop();
  });

  it('truncated search and failed fallback → trip:search_incomplete, never trip:no_drivers', async () => {
    const ctx = setup({ maxWaves: 2 });
    ctx.service.findNearby = async () => ({ captains: [], searchedRadiusM: 3_000, cellsQueried: 0, candidatesScanned: 0, complete: false, truncatedReason: 'time_budget', stats: { fineCells: 0, coarseCells: 0, storeCalls: 0, h3Ms: 0, storeMs: 0 } });
    ctx.eligibility.snapshots = null;
    await ctx.dispatcher.onTripRequested(trip());
    expect(ctx.emitter.to('trip:no_drivers')).toEqual([]);
    expect(ctx.emitter.sent.find((e) => e.event === 'trip:search_incomplete')?.payload).toMatchObject({ reason: 'search_budget' });
  });
});

// ------------------------------------------------------------------ leases

describe('distribution lease: renewal and fencing', () => {
  it('a worker whose lease was taken over stops issuing offers', async () => {
    const clock = { t: Date.now() };
    const store = new MemoryDispatchStore(() => clock.t);
    const w1 = setup({ batchSize: 1, leaseTtlMs: 1_000 }, store);
    const w2 = setup({ batchSize: 1, leaseTtlMs: 1_000 }, store);
    for (const ctx of [w1, w2]) for (let i = 0; i < 5; i++) await ctx.place(`c${i}`, ...offset(...PICKUP, 100 + i * 100, 0));
    const t = trip();
    await w1.dispatcher.onTripRequested(t);
    expect(w1.emitter.to('trip:new')).toEqual(['c0']);
    clock.t += 5_000; // w1 stalled past its lease (GC pause, network partition, …)
    const r2 = await w2.dispatcher.onTripRequested(t);
    expect((r2 as any).dispatch?.duplicate).toBeUndefined();
    expect(w2.emitter.to('trip:new')).toEqual(['c1']);
    // w1 wakes up (a decline arrives at w1): renewal fails, no new offer from w1
    expect(await w1.dispatcher.decline(String(t._id), 'c0')).toBe(true);
    expect(w1.emitter.to('trip:new')).toEqual(['c0']);
    expect(w1.dispatcher.metrics.counters.leaseLost).toBe(1);
    expect(w1.dispatcher.activeDispatches).toBe(0);
    w2.dispatcher.stop();
  });
});

describe.each([
  ['memory', () => new MemoryDispatchStore()],
  [
    'redis',
    () => {
      const p = uniquePrefix('lease');
      prefixes.push(p);
      return new RedisDispatchStore(redis!, p);
    },
  ],
] as [string, () => DispatchStore][])('%s dispatch store: lease and consistency', (name, factory) => {
  const run = (title: string, fn: (s: DispatchStore) => Promise<void>) =>
    itInfra(name === 'redis' ? ['redis'] : [], title, async () => fn(factory()));
  const later = () => Date.now() + 60_000;

  run('renew and release only by the owner; fenced writes refused for a stale owner', async (s) => {
    expect(await s.claim('t', 'A', 1_000)).toBe(true);
    expect(await s.renew('t', 'B', 10_000)).toBe(false);
    await s.release('t', 'B');
    expect(await s.claim('t', 'B', 10_000)).toBe(false);
    expect(await s.addOffers('t', ['c1'], later(), 1, 'A')).toEqual(['c1']);
    await new Promise((r) => setTimeout(r, 1_100)); // A's lease expires
    expect(await s.claim('t', 'B', 10_000)).toBe(true);
    expect(await s.renew('t', 'A', 10_000)).toBe(false);
    expect(await s.addOffers('t', ['c2'], later(), 1, 'A')).toBeNull(); // fenced
    expect(await s.addOffers('t', ['c2'], later(), 1, 'B')).toEqual(['c2']);
    expect((await s.offered('t')).sort()).toEqual(['c1', 'c2']);
  });

  run('clearTrip closes every per-captain offer and the lease in one step', async (s) => {
    await s.claim('t2', 'A', 10_000);
    await s.addOffers('t2', ['c1', 'c2', 'c3'], later(), 1, 'A');
    expect((await s.clearTrip('t2')).sort()).toEqual(['c1', 'c2', 'c3']);
    const counts = await s.openOfferCounts(['c1', 'c2', 'c3'], Date.now());
    expect([...counts.values()]).toEqual([0, 0, 0]);
    expect(await s.offered('t2')).toEqual([]);
    expect(await s.claim('t2', 'B', 10_000)).toBe(true); // lease gone too
  });

  run('an abandoned distribution cannot hold captain capacity beyond the offer expiry', async (s) => {
    await s.claim('t3', 'A', 10_000);
    await s.addOffers('t3', ['c9'], Date.now() + 50, 1, 'A'); // worker then crashes: no endOffers
    await new Promise((r) => setTimeout(r, 80));
    expect((await s.openOfferCounts(['c9'], Date.now())).get('c9')).toBe(0);
    await s.claim('t4', 'B', 10_000);
    expect(await s.addOffers('t4', ['c9'], later(), 1, 'B')).toEqual(['c9']);
  });
});

it('RedisDispatchStore refuses a Redis Cluster client (scripts derive keys at run time)', () => {
  expect(() => new RedisDispatchStore({ isCluster: true } as any)).toThrow(/Cluster/);
});

describe('destructive benchmark guards', () => {
  const prior = process.env.BENCH_ALLOW_DESTRUCTIVE;
  beforeAll(() => {
    process.env.BENCH_ALLOW_DESTRUCTIVE = 'true';
  });
  afterAll(() => {
    if (prior === undefined) delete process.env.BENCH_ALLOW_DESTRUCTIVE;
    else process.env.BENCH_ALLOW_DESTRUCTIVE = prior;
  });

  it('refuses the default Redis database and non-benchmark MongoDB databases', () => {
    expect(() => assertDisposableRedis('redis://127.0.0.1:6379/0')).toThrow(/db 0 is never allowed/);
    expect(() => assertDisposableMongo('mongodb://127.0.0.1:27017/production')).toThrow(/does not match/);
  });

  it('requires explicit opt-in before any benchmark target can be destructive', () => {
    const priorFlag = process.env.BENCH_ALLOW_DESTRUCTIVE;
    delete process.env.BENCH_ALLOW_DESTRUCTIVE;
    try {
      expect(() => assertDisposableRedis('redis://127.0.0.1:6379/12')).toThrow(/BENCH_ALLOW_DESTRUCTIVE=true/);
    } finally {
      process.env.BENCH_ALLOW_DESTRUCTIVE = priorFlag;
    }
  });

  it('checks the connected database name before dropping it', async () => {
    const dropDatabase = jest.fn();
    await expect(
      safeDropDatabase({ name: 'production', dropDatabase }, 'mongodb://127.0.0.1:27017/byatjo_bench_dispatch', 'bench'),
    ).rejects.toThrow(/differs from the validated URI/);
    expect(dropDatabase).not.toHaveBeenCalled();
  });
});
