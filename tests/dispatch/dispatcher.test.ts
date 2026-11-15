/**
 * Dispatcher (DISPATCH_STRATEGY=h3) against the real Step 2 location service
 * and H3 index (in-memory store), with a counting fake for the MongoDB
 * eligibility queries and a recording emitter.
 */
import { loadDispatchConfig, type DispatchConfig } from '../../src/dispatch/config';
import { Dispatcher, type DispatchEmitter, type DispatchTrip } from '../../src/dispatch/Dispatcher';
import type { DispatchEligibility, VehicleRequirement } from '../../src/dispatch/eligibility';
import { FallbackDispatchStore, MemoryDispatchStore, type DispatchStore } from '../../src/dispatch/store';
import { haversineM } from '../../src/location/geo';
import { LocationService } from '../../src/location/LocationService';
import { LocationMetrics } from '../../src/location/metrics';
import { storeOptionsFrom } from '../../src/location/runtime';
import { MemoryLocationStore } from '../../src/location/store/MemoryLocationStore';
import type { NearbyCaptain } from '../../src/location/types';
import { FakeSink, makeFix, offset, rng, sleep, testConfig } from '../location/helpers';
import { Driver } from '../../src/models/DriverModel';

const PICKUP: [number, number] = [31.95, 35.91];

class Emitter implements DispatchEmitter {
  sent: { rooms: string[]; event: string; payload: any }[] = [];
  driversOnline = 0;
  emit(rooms: string | string[], event: string, payload: unknown) {
    this.sent.push({ rooms: Array.isArray(rooms) ? rooms : [rooms], event, payload });
  }
  localRoomSize() {
    return this.driversOnline;
  }
  to(event: string) {
    return this.sent.filter((s) => s.event === event).flatMap((s) => s.rooms.map((r) => r.replace(/^user:/, '')));
  }
}

class FakeEligibility implements DispatchEligibility {
  queries = 0;
  busy = new Set<string>();
  cars = new Map<string, { carKind?: string; transportType?: number }>();
  closed = new Set<string>();
  snapshots: NearbyCaptain[] = [];
  trips = new Map<string, any>();
  async busyCaptains(ids: string[]) {
    this.queries++;
    return new Set(ids.filter((i) => this.busy.has(i)));
  }
  async vehicleMatches(ids: string[], req: VehicleRequirement) {
    this.queries++;
    return new Set(
      ids.filter((i) => {
        const c = this.cars.get(i);
        return !!c && (!req.carKind || c.carKind === req.carKind) && (req.transportType === undefined || c.transportType === req.transportType);
      }),
    );
  }
  async tripOpen(tripId: string) {
    this.queries++;
    return !this.closed.has(tripId);
  }
  async openTrips(ids: string[]) {
    this.queries++;
    return ids.filter((i) => !this.closed.has(i) && this.trips.has(i)).map((i) => this.trips.get(i));
  }
  async nearbyFromSnapshots(lat: number, lng: number, radiusM: number, limit: number) {
    this.queries++;
    return this.snapshots
      .map((s) => ({ ...s, distanceM: haversineM(lat, lng, s.lat, s.lng) }))
      .filter((s) => s.distanceM <= radiusM)
      .sort((a, b) => a.distanceM - b.distanceM)
      .slice(0, limit);
  }
}

let tripSeq = 0;
const trip = (over: Partial<DispatchTrip> = {}): DispatchTrip => ({
  _id: `trip${++tripSeq}`,
  riderId: 'rider1',
  pickup: { lat: PICKUP[0], lng: PICKUP[1] },
  dropoff: { lat: PICKUP[0] + 0.05, lng: PICKUP[1] },
  status: 'requested',
  fare: 20,
  ...over,
});

const setup = (over: Partial<DispatchConfig> = {}, storeOverride?: DispatchStore) => {
  const locCfg = testConfig({ ratePerSec: 0 });
  const locStore = new MemoryLocationStore(storeOptionsFrom(locCfg));
  const service = new LocationService({
    store: locStore,
    sink: new FakeSink(),
    config: locCfg,
    metrics: new LocationMetrics(),
    emitter: { toRoom: () => undefined, toAll: () => undefined },
  });
  const config = loadDispatchConfig({}, { strategy: 'h3', offerTimeoutMs: 60, initialRadiusM: 2_000, maxRadiusM: 16_000, ...over });
  const emitter = new Emitter();
  const eligibility = new FakeEligibility();
  const store = storeOverride ?? new MemoryDispatchStore();
  const dispatcher = new Dispatcher({ config, emitter, store, eligibility, location: { service, store: locStore } as any });
  const place = (id: string, lat: number, lng: number) => locStore.setOnline(makeFix(id, lat, lng, Date.now(), {}, locCfg.h3Resolution));
  return { dispatcher, emitter, eligibility, store, locStore, service, config, place };
};

/** n captains spread around the pickup, deterministic. */
const spread = async (place: (id: string, lat: number, lng: number) => Promise<void>, n: number, radiusM: number, seed = 1) => {
  const r = rng(seed);
  const pts: { id: string; lat: number; lng: number; d: number }[] = [];
  for (let i = 0; i < n; i++) {
    const dist = radiusM * Math.sqrt(r());
    const ang = r() * 2 * Math.PI;
    const [lat, lng] = offset(...PICKUP, dist * Math.cos(ang), dist * Math.sin(ang));
    await place(`c${i}`, lat, lng);
    pts.push({ id: `c${i}`, lat, lng, d: haversineM(PICKUP[0], PICKUP[1], lat, lng) });
  }
  return pts.sort((a, b) => a.d - b.d);
};

afterEach(() => undefined);

describe('H3 dispatch: candidate selection', () => {
  it('2,000 captains: offers only the 5 nearest, never broadcasts, one eligibility query', async () => {
    const ctx = setup();
    const pts = await spread(ctx.place, 2000, 20_000);
    const res = await ctx.dispatcher.onTripRequested(trip());
    const offered = ctx.emitter.to('trip:new');
    expect(offered).toEqual(pts.slice(0, 5).map((p) => p.id));
    expect(ctx.emitter.sent.some((s) => s.rooms.includes('drivers:online'))).toBe(false);
    expect(ctx.eligibility.queries).toBe(1); // busy check for the whole candidate list
    expect(ctx.dispatcher.metrics.counters.messages).toBe(6); // 5 offers + the rider
    expect(res).toMatchObject({ dispatch: { strategy: 'h3', wave: 1, offered: 5 } });
    expect((res.nearbyDrivers as any[]).length).toBeLessThanOrEqual(ctx.config.searchLimit);
    ctx.dispatcher.stop();
  });

  it('100 nearby captains: nearest first; a decline goes to the next nearest', async () => {
    const ctx = setup({ offerTimeoutMs: 10_000 });
    const pts = await spread(ctx.place, 100, 1500, 2);
    const t = trip();
    await ctx.dispatcher.onTripRequested(t);
    expect(ctx.emitter.to('trip:new')).toEqual(pts.slice(0, 5).map((p) => p.id));
    expect(await ctx.dispatcher.decline(String(t._id), pts[0].id)).toBe(true);
    expect(ctx.emitter.to('trip:new')).toEqual(pts.slice(0, 6).map((p) => p.id));
    expect(await ctx.dispatcher.decline(String(t._id), pts[0].id)).toBe(false); // no open offer any more
    expect(await ctx.dispatcher.decline(String(t._id), 'stranger')).toBe(false);
    ctx.dispatcher.stop();
  });

  it('no nearby captains: rider gets trip:no_drivers at once, no offers', async () => {
    const ctx = setup();
    const t = trip();
    const res = await ctx.dispatcher.onTripRequested(t);
    expect(ctx.emitter.to('trip:new')).toEqual([]);
    expect(ctx.emitter.sent.find((s) => s.event === 'trip:no_drivers')).toMatchObject({
      rooms: ['user:rider1'],
      payload: { tripId: String(t._id), searchedRadiusKm: 16, waves: ctx.config.maxWaves },
    });
    expect(res).toMatchObject({ searchRadiusKm: null, nearbyDrivers: [] });
  });

  it('captains outside the maximum radius are never offered', async () => {
    const ctx = setup();
    await ctx.place('far', ...offset(...PICKUP, 20_000, 0)); // maxRadiusM = 16 km
    await ctx.place('farther', ...offset(...PICKUP, 0, -30_000));
    await ctx.dispatcher.onTripRequested(trip());
    expect(ctx.emitter.to('trip:new')).toEqual([]);
  });

  it('captains across H3 cell boundaries are found (brute-force order)', async () => {
    const ctx = setup({ batchSize: 20, maxPendingPerTrip: 20 });
    // a ring of captains 50–400 m around the pickup crosses several res-9 cells
    const pts: { id: string; d: number }[] = [];
    for (let i = 0; i < 20; i++) {
      const dist = 50 + i * 18;
      const [lat, lng] = offset(...PICKUP, dist * Math.cos(i), dist * Math.sin(i));
      await ctx.place(`b${i}`, lat, lng);
      pts.push({ id: `b${i}`, d: haversineM(PICKUP[0], PICKUP[1], lat, lng) });
    }
    await ctx.dispatcher.onTripRequested(trip());
    expect(ctx.emitter.to('trip:new')).toEqual(pts.sort((a, b) => a.d - b.d).map((p) => p.id));
  });

  it('excludes offline, busy, reserved and the rider themself', async () => {
    const ctx = setup({ batchSize: 10 });
    const pts = await spread(ctx.place, 12, 1000, 3);
    const [off, busy, reservedRedis, reservedOffer, riderAsCaptain] = pts.map((p) => p.id);
    await ctx.locStore.setOffline(off);
    ctx.eligibility.busy.add(busy);
    await ctx.locStore.setAvailability(reservedRedis, 'reserved');
    await ctx.store.addOffers('other-trip', [reservedOffer], Date.now() + 60_000, 1); // already holds an offer
    await ctx.dispatcher.onTripRequested(trip({ riderId: riderAsCaptain }));
    const offered = ctx.emitter.to('trip:new');
    for (const id of [off, busy, reservedRedis, reservedOffer, riderAsCaptain]) expect(offered).not.toContain(id);
    expect(offered).toHaveLength(7);
    ctx.dispatcher.stop();
  });

  it('optional vehicle matching uses one batched query', async () => {
    const ctx = setup({ matchVehicle: true, batchSize: 10 });
    const pts = await spread(ctx.place, 6, 800, 4);
    ctx.eligibility.cars.set(pts[0].id, { carKind: 'truck', transportType: 1 });
    ctx.eligibility.cars.set(pts[3].id, { carKind: 'truck', transportType: 1 });
    ctx.eligibility.cars.set(pts[1].id, { carKind: 'hafza', transportType: 1 });
    await ctx.dispatcher.onTripRequested(trip({ carKind: 'truck', transportType: 1 }));
    expect(ctx.emitter.to('trip:new')).toEqual([pts[0].id, pts[3].id]);
    expect(ctx.eligibility.queries).toBe(2);
    ctx.dispatcher.stop();
  });
});

describe('H3 dispatch: waves and lifecycle', () => {
  it('offers expire after the timeout and the next wave widens the radius', async () => {
    const ctx = setup({ batchSize: 2, offerTimeoutMs: 60, initialRadiusM: 1_000 });
    await ctx.place('near1', ...offset(...PICKUP, 300, 0));
    await ctx.place('near2', ...offset(...PICKUP, -400, 0));
    await ctx.place('mid', ...offset(...PICKUP, 1_500, 0)); // only in wave 2 (2 km)
    await ctx.dispatcher.onTripRequested(trip());
    expect(ctx.emitter.to('trip:new')).toEqual(['near1', 'near2']);
    await sleep(120);
    expect(ctx.emitter.to('trip:offer:expired').sort()).toEqual(['near1', 'near2']);
    expect(ctx.emitter.to('trip:new')).toEqual(['near1', 'near2', 'mid']);
    const wave2 = ctx.emitter.sent.filter((s) => s.event === 'trip:new').at(-1)!;
    expect(wave2.payload.offer.wave).toBe(2);
    ctx.dispatcher.stop();
  });

  it('after the last wave the rider is told no captain accepted', async () => {
    const ctx = setup({ batchSize: 1, offerTimeoutMs: 30, maxWaves: 2 });
    await ctx.place('only', ...offset(...PICKUP, 200, 0));
    const t = trip();
    await ctx.dispatcher.onTripRequested(t);
    await sleep(150);
    expect(ctx.emitter.to('trip:no_drivers')).toEqual(['rider1']);
    expect(ctx.dispatcher.activeDispatches).toBe(0);
  });

  it('a trip taken elsewhere stops the waves; other offered captains get trip:taken', async () => {
    const ctx = setup({ offerTimeoutMs: 10_000 });
    const pts = await spread(ctx.place, 10, 1000, 5);
    const t = trip();
    await ctx.dispatcher.onTripRequested(t);
    await ctx.dispatcher.onTripAssigned(String(t._id), pts[2].id);
    expect(ctx.emitter.to('trip:taken').sort()).toEqual([pts[0], pts[1], pts[3], pts[4]].map((p) => p.id).sort());
    expect(ctx.dispatcher.activeDispatches).toBe(0);
    // freed: the same captains can be offered another trip
    expect((await ctx.store.openOfferCounts([pts[0].id], Date.now())).get(pts[0].id)).toBe(0);
  });

  it('a trip closed while waiting is detected at the timeout (no further waves)', async () => {
    const ctx = setup({ batchSize: 1, offerTimeoutMs: 40 });
    await spread(ctx.place, 5, 1000, 6);
    const t = trip();
    await ctx.dispatcher.onTripRequested(t);
    ctx.eligibility.closed.add(String(t._id));
    await sleep(100);
    expect(ctx.emitter.to('trip:new')).toHaveLength(1);
    expect(ctx.dispatcher.activeDispatches).toBe(0);
  });

  it('cancellation notifies only the offered captains', async () => {
    const ctx = setup({ offerTimeoutMs: 10_000, batchSize: 3 });
    const pts = await spread(ctx.place, 8, 1000, 7);
    const t = trip();
    await ctx.dispatcher.onTripRequested(t);
    await ctx.dispatcher.notifyCancelled(String(t._id), { tripId: String(t._id), status: 'cancelled' });
    expect(ctx.emitter.to('trip:cancelled').sort()).toEqual(pts.slice(0, 3).map((p) => p.id).sort());
    expect(ctx.emitter.sent.some((s) => s.rooms.includes('drivers:online'))).toBe(false);
  });

  it('a captain changing availability between waves is not offered in the next wave', async () => {
    const ctx = setup({ batchSize: 1, offerTimeoutMs: 40 });
    const pts = await spread(ctx.place, 4, 800, 8);
    await ctx.dispatcher.onTripRequested(trip());
    expect(ctx.emitter.to('trip:new')).toEqual([pts[0].id]);
    ctx.eligibility.busy.add(pts[1].id); // took another trip
    await ctx.locStore.setOffline(pts[2].id); // went off duty
    await sleep(70);
    expect(ctx.emitter.to('trip:new')).toEqual([pts[0].id, pts[3].id]);
    ctx.dispatcher.stop();
  });

  it('a captain whose last socket closed is not offered; open offers are redelivered on reconnect', async () => {
    const ctx = setup({ offerTimeoutMs: 10_000, batchSize: 1 });
    await ctx.place('gone', ...offset(...PICKUP, 100, 0));
    await ctx.place('here', ...offset(...PICKUP, 400, 0));
    await ctx.locStore.endSession('gone', 'i1:s1', Date.now()); // disconnected
    const t = trip();
    ctx.eligibility.trips.set(String(t._id), t);
    await ctx.dispatcher.onTripRequested(t);
    expect(ctx.emitter.to('trip:new')).toEqual(['here']);
    const got: any[] = [];
    expect(await ctx.dispatcher.onCaptainConnected('here', (_e, p) => got.push(p))).toBe(1);
    expect(got[0]).toMatchObject({ tripId: String(t._id), offer: { redelivered: true } });
    expect(await ctx.dispatcher.onCaptainConnected('gone', () => undefined)).toBe(0);
    ctx.dispatcher.stop();
  });
});

describe('H3 dispatch: concurrency and failure modes', () => {
  it('bounds legacy no-driver geo searches instead of issuing 100 sequential radius queries', async () => {
    const ctx = setup({ strategy: 'legacy' });
    const find = jest.spyOn(Driver, 'find').mockResolvedValue([] as never);
    try {
      await ctx.dispatcher.onTripRequested(trip());
      expect(find).toHaveBeenCalledTimes(8);
      expect(ctx.dispatcher.metrics.counters.legacyMongoQueries).toBe(8);
    } finally {
      find.mockRestore();
      ctx.dispatcher.stop();
    }
  });

  it('concurrent orders never give a captain more than maxOffersPerCaptain open offers', async () => {
    const ctx = setup({ offerTimeoutMs: 10_000, batchSize: 3 });
    await spread(ctx.place, 30, 2000, 9);
    const trips = Array.from({ length: 20 }, () => trip());
    await Promise.all(trips.map((t) => ctx.dispatcher.onTripRequested(t)));
    const offers = ctx.emitter.to('trip:new');
    // 30 captains, 1 open offer each: exactly 30 offers, every captain once
    expect(offers).toHaveLength(30);
    expect(new Set(offers).size).toBe(30);
    const counts = await ctx.store.openOfferCounts([...new Set(offers)], Date.now());
    expect(Math.max(...counts.values())).toBe(1);
    // the first 10 trips got 3 captains each; the rest found everyone reserved
    const perTrip = ctx.emitter.sent.filter((e) => e.event === 'trip:new').map((e) => e.payload.tripId);
    expect(new Set(perTrip).size).toBe(10);
    ctx.dispatcher.stop();
  });

  it('sequential orders respect maxOffersPerCaptain exactly', async () => {
    const ctx = setup({ offerTimeoutMs: 10_000, batchSize: 3 });
    await spread(ctx.place, 9, 2000, 10);
    for (let i = 0; i < 4; i++) await ctx.dispatcher.onTripRequested(trip());
    const offers = ctx.emitter.to('trip:new');
    expect(new Set(offers).size).toBe(offers.length);
    expect(offers).toHaveLength(9);
    ctx.dispatcher.stop();
  });

  it('a duplicate distribution attempt for the same trip is suppressed', async () => {
    const ctx = setup({ offerTimeoutMs: 10_000 });
    await spread(ctx.place, 20, 1000, 11);
    const t = trip();
    const [a, b] = await Promise.all([ctx.dispatcher.onTripRequested(t), ctx.dispatcher.onTripRequested(t)]);
    expect([a.dispatch, b.dispatch].filter((d: any) => d?.duplicate)).toHaveLength(1);
    const offers = ctx.emitter.to('trip:new');
    expect(new Set(offers).size).toBe(offers.length);
    expect(offers).toHaveLength(5);
    expect(ctx.dispatcher.metrics.counters.duplicateSuppressed).toBe(1);
    ctx.dispatcher.stop();
  });

  it('slow spatial index: dispatch still completes, latency is recorded', async () => {
    const ctx = setup({ offerTimeoutMs: 10_000 });
    await spread(ctx.place, 20, 1000, 12);
    const orig = ctx.service.findNearby.bind(ctx.service);
    ctx.service.findNearby = async (q) => {
      await sleep(150);
      return orig(q);
    };
    await ctx.dispatcher.onTripRequested(trip());
    expect(ctx.emitter.to('trip:new')).toHaveLength(5);
    expect(ctx.dispatcher.metrics.searchMs.percentiles([50]).p50).toBeGreaterThanOrEqual(140);
    ctx.dispatcher.stop();
  });

  it('spatial index unavailable: falls back to one MongoDB snapshot query', async () => {
    const ctx = setup({ offerTimeoutMs: 10_000 });
    ctx.service.findNearby = async () => {
      throw new Error('Connection is closed');
    };
    ctx.eligibility.snapshots = [1, 2, 3].map((i) => {
      const [lat, lng] = offset(...PICKUP, i * 100, 0);
      return { captainId: `s${i}`, lat, lng, distanceM: 0, availability: 'available' as const, lastUpdateAt: Date.now() };
    });
    await ctx.dispatcher.onTripRequested(trip());
    expect(ctx.emitter.to('trip:new')).toEqual(['s1', 's2', 's3']);
    expect(ctx.dispatcher.metrics.counters.degradedSearch).toBe(1);
    ctx.dispatcher.stop();
  });

  it('dispatch store unavailable: falls back to process memory per call', async () => {
    const broken: DispatchStore = new Proxy({} as DispatchStore, {
      get: (_t, prop) => (prop === 'kind' ? 'redis' : async () => {
        throw new Error('ETIMEDOUT');
      }),
    });
    let degraded = 0;
    const ctx = setup({ offerTimeoutMs: 10_000 }, new FallbackDispatchStore(broken, () => degraded++));
    await spread(ctx.place, 10, 1000, 13);
    await ctx.dispatcher.onTripRequested(trip());
    expect(ctx.emitter.to('trip:new')).toHaveLength(5);
    expect(degraded).toBeGreaterThan(0);
    ctx.dispatcher.stop();
  });

  it('scheduled trips keep the broadcast path unless DISPATCH_SCHEDULED_MODE=h3', () => {
    const ctx = setup();
    expect(ctx.dispatcher.strategyFor({ isScheduled: true })).toBe('legacy');
    expect(ctx.dispatcher.strategyFor({ isScheduled: false })).toBe('h3');
    const h3 = setup({ scheduledMode: 'h3' });
    expect(h3.dispatcher.strategyFor({ isScheduled: true })).toBe('h3');
    const legacy = setup({ strategy: 'legacy' });
    expect(legacy.dispatcher.strategyFor({ isScheduled: false })).toBe('legacy');
  });

  it('memory stays bounded: finished trips leave no state behind', async () => {
    const store = new MemoryDispatchStore();
    const ctx = setup({ offerTimeoutMs: 20, maxWaves: 1 }, store);
    await spread(ctx.place, 50, 2000, 14);
    for (let i = 0; i < 200; i++) {
      const t = trip();
      await ctx.dispatcher.onTripRequested(t);
      if (i % 2) await ctx.dispatcher.onTripAssigned(String(t._id), 'c0');
    }
    await sleep(80);
    store.sweep(Date.now() + 2 * 60 * 60_000);
    expect(ctx.dispatcher.activeDispatches).toBe(0);
    expect(store.sizes()).toEqual({ locks: 0, trips: 0, captains: 0 });
  });
});
