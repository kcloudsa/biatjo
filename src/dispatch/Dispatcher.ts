import { randomUUID } from 'crypto';
import { Driver } from '../models/DriverModel';
import { LatencyReservoir } from '../location/bounded';
import type { LocationRuntime } from '../location/runtime';
import type { NearbyCaptain } from '../location/types';
import { DRIVERS_ONLINE_ROOM } from '../SocketEvent/UserIdentify';
import { userRoom } from '../SocketEvent/Rooms';
import { waveRadiusM, type DispatchConfig } from './config';
import type { DispatchEligibility } from './eligibility';
import type { DispatchStore } from './store';
import { safeRedisError } from '../location/redisUrl';

/** Socket.IO fan-out, injected so the dispatcher can be tested without a server. */
export interface DispatchEmitter {
  emit(rooms: string | string[], event: string, payload: unknown): void;
  /** Sockets in a room on this instance (metrics only). */
  localRoomSize(room: string): number;
}

/** Fields of a trip document the dispatcher needs. */
export interface DispatchTrip {
  _id: unknown;
  riderId: string;
  pickup: { lat: number; lng: number; address?: string };
  dropoff: { lat: number; lng: number; address?: string };
  loadDescription?: string;
  loadWeight?: number;
  carKind?: string;
  transportType?: number;
  isScheduled?: boolean;
  tripTime?: number;
  status: string;
  fare?: number;
  negotiationCount?: number;
  riderOffer?: { amount: number; version: number };
}

export class DispatchMetrics {
  readonly counters = {
    requests: 0,
    legacyRequests: 0,
    h3Requests: 0,
    waves: 0,
    offers: 0,
    redeliveredOffers: 0,
    duplicateSuppressed: 0,
    declines: 0,
    expiredOffers: 0,
    assigned: 0,
    cancelled: 0,
    noDrivers: 0,
    degradedSearch: 0,
    degradedStore: 0,
    overCapacity: 0,
    /** Index search cut short by a budget (fell back to the MongoDB snapshot search). */
    incompleteSearch: 0,
    /** Extra reads because all nearest candidates were filtered out. */
    saturatedRequeries: 0,
    /** Waves whose candidate scan budget ran out while still saturated. */
    candidateScanExhausted: 0,
    /** Runs ended with trip:search_incomplete instead of trip:no_drivers. */
    searchIncompleteResults: 0,
    /** Runs stopped because another worker took the distribution lease. */
    leaseLost: 0,
    searchFineCells: 0,
    searchCoarseCells: 0,
    /** Location-store script calls made by searches (≈ Redis round trips). */
    searchStoreCalls: 0,
    /** Socket.IO deliveries (one per receiving socket for broadcasts, per captain room for offers). */
    messages: 0,
    legacyMongoQueries: 0,
  };
  /** Candidate lookup in the spatial index (Redis round-trips), ms. */
  readonly searchMs = new LatencyReservoir(10_000);
  /** Eligibility filtering (store + one MongoDB query), ms. */
  readonly filterMs = new LatencyReservoir(10_000);
  /** Request → first offers emitted (or no-driver result), ms. */
  readonly dispatchMs = new LatencyReservoir(10_000);
  /** H3 cover computation inside searches (CPU), ms. */
  readonly h3Ms = new LatencyReservoir(10_000);
  /** Waiting for the location store inside searches (Redis network + script), ms. */
  readonly storeMs = new LatencyReservoir(10_000);
  /** Atomic offer insert (dispatch store), ms. */
  readonly offerMs = new LatencyReservoir(10_000);
  /** Socket.IO emit calls, ms. */
  readonly emitMs = new LatencyReservoir(10_000);

  snapshot() {
    const p = (r: LatencyReservoir) => r.percentiles([50, 95, 99]);
    return {
      counters: { ...this.counters },
      searchMs: p(this.searchMs),
      filterMs: p(this.filterMs),
      dispatchMs: p(this.dispatchMs),
      h3Ms: p(this.h3Ms),
      storeMs: p(this.storeMs),
      offerMs: p(this.offerMs),
      emitMs: p(this.emitMs),
    };
  }
}

interface Run {
  tripId: string;
  /** Lock owner of this distribution run (unique per run). */
  owner: string;
  riderId: string;
  lat: number;
  lng: number;
  vehicle: { carKind?: string; transportType?: number };
  payload: Record<string, unknown>;
  wave: number;
  radiusM: number;
  offeredIds: Set<string>;
  open: Set<string>;
  timer?: NodeJS.Timeout;
  closed: boolean;
  lastCandidates: NearbyCaptain[];
  /** The last wave's search was not complete (budget): never claim "no captain". */
  incomplete: boolean;
}

const tripNewPayload = (t: DispatchTrip) => ({
  tripId: String(t._id),
  riderId: t.riderId,
  pickup: t.pickup,
  dropoff: t.dropoff,
  loadDescription: t.loadDescription,
  loadWeight: t.loadWeight,
  carKind: t.carKind,
  transportType: t.transportType,
  isScheduled: t.isScheduled,
  tripTime: t.tripTime,
  status: t.status,
  initialFare: t.fare ? t.fare : 0,
  // Version of the rider's price; captains may send it back with trip:accept
  offerVersion: t.riderOffer?.version,
});

const ms = (t0: bigint) => Number(process.hrtime.bigint() - t0) / 1e6;

export interface DispatcherDeps {
  config: DispatchConfig;
  emitter: DispatchEmitter;
  store: DispatchStore;
  eligibility: DispatchEligibility;
  /** Step 2 location runtime (spatial index). */
  location: LocationRuntime | null;
  metrics?: DispatchMetrics;
  now?: () => number;
}

/**
 * Order distribution.
 *
 *  legacy: trip:new to every online captain (drivers:online) + the old
 *          nearby search (kept identical for rollback).
 *  h3:     bounded waves. Each wave searches the H3 index around the pickup
 *          (radius doubles, last wave = maxRadiusM), filters candidates
 *          (rider, already offered, open offers per captain, busy in MongoDB,
 *          optional vehicle), and offers the trip to the `batchSize` nearest
 *          captains through their private rooms user:<id>. Offers stay open
 *          offerTimeoutMs; a decline frees the slot for the next candidate.
 *
 * Offers are invitations only. Who gets the trip is decided exclusively by
 * the existing conditional claim in trip:accept / offer:accept /
 * POST /trips/accept (Step 2A): exactly one captain can win.
 */
export class Dispatcher {
  readonly config: DispatchConfig;
  readonly metrics: DispatchMetrics;
  private readonly emitter: DispatchEmitter;
  private readonly store: DispatchStore;
  private readonly eligibility: DispatchEligibility;
  private readonly location: LocationRuntime | null;
  private readonly now: () => number;
  private readonly owner = randomUUID();
  private readonly runs = new Map<string, Run>();
  private stopped = false;

  constructor(deps: DispatcherDeps) {
    this.config = deps.config;
    this.emitter = deps.emitter;
    this.store = deps.store;
    this.eligibility = deps.eligibility;
    this.location = deps.location;
    this.metrics = deps.metrics ?? new DispatchMetrics();
    this.now = deps.now ?? Date.now;
  }

  get activeDispatches() {
    return this.runs.size;
  }

  stop() {
    this.stopped = true;
    for (const r of this.runs.values()) if (r.timer) clearTimeout(r.timer);
    this.runs.clear();
  }

  private send(rooms: string | string[], event: string, payload: unknown, recipients: number) {
    this.metrics.counters.messages += recipients;
    const t0 = process.hrtime.bigint();
    this.emitter.emit(rooms, event, payload);
    this.metrics.emitMs.record(ms(t0));
  }

  /** Which strategy a new trip uses. */
  strategyFor(trip: Pick<DispatchTrip, 'isScheduled'>) {
    if (this.config.strategy !== 'h3') return 'legacy' as const;
    if (trip.isScheduled && this.config.scheduledMode === 'broadcast') return 'legacy' as const;
    return 'h3' as const;
  }

  /**
   * Distributes a newly created trip. Returns the payload sent to the rider
   * (`rider:request_trip`), which the request handlers also put in their
   * ack / HTTP response (unchanged shape: searchRadiusKm, nearbyDrivers).
   */
  async onTripRequested(trip: DispatchTrip): Promise<Record<string, unknown>> {
    const t0 = process.hrtime.bigint();
    this.metrics.counters.requests++;
    const strategy = this.strategyFor(trip);
    try {
      return strategy === 'h3' ? await this.distributeH3(trip) : await this.distributeLegacy(trip);
    } finally {
      this.metrics.dispatchMs.record(ms(t0));
    }
  }

  private riderPayload(trip: DispatchTrip, searchRadiusKm: number | null, nearby: { driverId: string; lastLocation: unknown }[]) {
    return {
      ...tripNewPayload(trip),
      fare: trip.fare,
      negotiationCount: trip.negotiationCount,
      searchRadiusKm,
      nearbyDrivers: nearby,
    };
  }

  // ------------------------------------------------------------------ legacy

  /** Legacy broadcast behavior with bounded geometric search-radius expansion. */
  private async distributeLegacy(trip: DispatchTrip) {
    this.metrics.counters.legacyRequests++;
    const driversOnline = this.emitter.localRoomSize(DRIVERS_ONLINE_ROOM);
    this.send(DRIVERS_ONLINE_ROOM, 'trip:new', tripNewPayload(trip), driversOnline);

    const pickupPoint = { type: 'Point', coordinates: [trip.pickup.lng, trip.pickup.lat] };
    const maxRadiusKm = 50;
    let radiusKm = 0.5;
    let nearbyDrivers: any[] = [];
    while (radiusKm <= maxRadiusKm && nearbyDrivers.length === 0) {
      this.metrics.counters.legacyMongoQueries++;
      nearbyDrivers = await Driver.find({
        online: true,
        location: { $near: { $geometry: pickupPoint, $maxDistance: radiusKm * 1000 } },
      });
      if (nearbyDrivers.length === 0) {
        if (radiusKm === maxRadiusKm) break;
        radiusKm = Math.min(radiusKm * 2, maxRadiusKm);
      }
    }
    const payload = this.riderPayload(
      trip,
      nearbyDrivers.length ? radiusKm : null,
      nearbyDrivers.map((d) => ({ driverId: d.driverId, lastLocation: d.lastLocation })),
    );
    // Online captains + the requesting rider's sockets
    this.send([DRIVERS_ONLINE_ROOM, userRoom(trip.riderId)], 'rider:request_trip', payload, driversOnline + 1);
    return payload;
  }

  // ------------------------------------------------------------------ h3

  private async distributeH3(trip: DispatchTrip) {
    this.metrics.counters.h3Requests++;
    const tripId = String(trip._id);
    const empty = this.riderPayload(trip, null, []);
    if (this.runs.size >= this.config.maxActiveDispatches) {
      // Bounded memory: refuse targeted distribution rather than queue timers.
      this.metrics.counters.overCapacity++;
      return this.distributeLegacy(trip);
    }
    const owner = `${this.owner}:${randomUUID().slice(0, 8)}`;
    if (this.runs.has(tripId) || !(await this.store.claim(tripId, owner, this.config.leaseTtlMs))) {
      this.metrics.counters.duplicateSuppressed++;
      return { ...empty, dispatch: { strategy: 'h3', duplicate: true } };
    }
    const run: Run = {
      tripId,
      owner,
      riderId: trip.riderId,
      lat: trip.pickup.lat,
      lng: trip.pickup.lng,
      vehicle: { carKind: trip.carKind, transportType: trip.transportType },
      payload: tripNewPayload(trip),
      wave: 0,
      radiusM: 0,
      offeredIds: new Set(),
      open: new Set(),
      closed: false,
      lastCandidates: [],
      incomplete: false,
    };
    this.runs.set(tripId, run);
    const offered = await this.advance(run);
    const nearby = run.lastCandidates.map((c) => ({
      driverId: c.captainId,
      lastLocation: { lat: c.lat, lng: c.lng, updatedAt: new Date(c.lastUpdateAt) },
    }));
    const payload = {
      ...this.riderPayload(trip, nearby.length ? Math.round(run.radiusM / 100) / 10 : null, nearby),
      dispatch: { strategy: 'h3', wave: run.wave, offered },
    };
    this.send(userRoom(trip.riderId), 'rider:request_trip', payload, 1);
    return payload;
  }

  /** Runs waves until offers were sent or all waves are exhausted. Returns offers sent. */
  private async advance(run: Run): Promise<number> {
    while (!run.closed && !this.stopped) {
      run.wave++;
      if (run.wave > this.config.maxWaves) {
        // Only a complete search of the last radius may tell the rider "no captain".
        await this.finish(run, run.incomplete ? 'search_incomplete' : 'no_drivers');
        return 0;
      }
      // Lease renewal: a worker that lost the trip's lease stops here.
      if (!(await this.store.renew(run.tripId, run.owner, this.config.leaseTtlMs))) {
        await this.finish(run, 'lease_lost');
        return 0;
      }
      this.metrics.counters.waves++;
      run.radiusM = waveRadiusM(this.config, run.wave);
      const { list: candidates, complete } = await this.findCandidates(run, run.radiusM, this.config.batchSize);
      run.incomplete = !complete;
      if (candidates.length) run.lastCandidates = candidates;
      const sent = await this.offer(run, candidates, this.config.batchSize);
      if (sent > 0 || run.open.size > 0) {
        this.schedule(run);
        return sent;
      }
    }
    return 0;
  }

  private schedule(run: Run) {
    if (run.timer) clearTimeout(run.timer);
    run.timer = setTimeout(() => {
      this.onTimeout(run).catch((err) => console.error('dispatch wave error', safeRedisError(err)));
    }, this.config.offerTimeoutMs);
    run.timer.unref?.();
  }

  private async onTimeout(run: Run) {
    if (run.closed) return;
    const expired = [...run.open];
    run.open.clear();
    if (expired.length) {
      this.metrics.counters.expiredOffers += expired.length;
      await this.store.endOffers(run.tripId, expired);
      this.send(expired.map(userRoom), 'trip:offer:expired', { tripId: run.tripId, reason: 'timeout' }, expired.length);
    }
    if (!(await this.eligibility.tripOpen(run.tripId))) {
      await this.finish(run, 'closed');
      return;
    }
    await this.advance(run);
  }

  /** One index search; snapshot data may provide candidates but cannot prove a complete live search. */
  private async search(run: Run, radiusM: number, limit: number, exclude: Set<string>) {
    if (this.location) {
      try {
        const res = await this.location.service.findNearby({
          lat: run.lat,
          lng: run.lng,
          radiusM,
          initialRadiusM: Math.min(this.config.initialRadiusM, radiusM),
          limit,
          availableOnly: true, // Redis availability: excludes RESERVED / ON_TRIP (fast filter)
          exclude,
        });
        const c = this.metrics.counters;
        c.searchFineCells += res.stats.fineCells;
        c.searchCoarseCells += res.stats.coarseCells;
        c.searchStoreCalls += res.stats.storeCalls;
        this.metrics.h3Ms.record(res.stats.h3Ms);
        this.metrics.storeMs.record(res.stats.storeMs);
        if (res.complete) return { found: res.captains, complete: true };
        this.metrics.counters.incompleteSearch++;
      } catch {
        this.metrics.counters.degradedSearch++;
      }
    }
    // Snapshot results are stale and cannot establish completeness for live captains.
    try {
      const found = await this.eligibility.nearbyFromSnapshots(run.lat, run.lng, radiusM, limit, this.config.fallbackMaxAgeMs, [...exclude]);
      return { found, complete: false };
    } catch {
      return { found: [] as NearbyCaptain[], complete: false };
    }
  }

  /**
   * Spatial search + eligibility filters. Never scans all captains; one
   * MongoDB query per filter per read. If every one of the `searchLimit`
   * nearest captains is filtered out (busy in MongoDB, reserved by another
   * offer, wrong vehicle), the next nearest are read (excluding those already
   * examined) until `need` eligible captains are found, the radius is
   * exhausted, or maxCandidateScan is reached. `complete` is false only when
   * a budget stopped the search with captains possibly left unexamined.
   */
  private async findCandidates(run: Run, radiusM: number, need: number): Promise<{ list: NearbyCaptain[]; complete: boolean }> {
    const exclude = new Set<string>([run.riderId, ...run.offeredIds]);
    const eligible: NearbyCaptain[] = [];
    let limit = this.config.searchLimit;
    let examined = 0;
    let complete = true;
    for (;;) {
      const t0 = process.hrtime.bigint();
      const res = await this.search(run, radiusM, limit, exclude);
      this.metrics.searchMs.record(ms(t0));
      if (!res.complete) complete = false;
      const t1 = process.hrtime.bigint();
      const fresh = res.found.filter((c) => c.captainId && !exclude.has(c.captainId) && c.distanceM <= radiusM);
      examined += fresh.length;
      if (fresh.length) {
        const ids = fresh.map((c) => c.captainId);
        const [counts, busy, vehicles] = await Promise.all([
          this.store.openOfferCounts(ids, this.now()).catch(() => new Map<string, number>()),
          this.eligibility.busyCaptains(ids),
          this.config.matchVehicle && (run.vehicle.carKind || run.vehicle.transportType !== undefined)
            ? this.eligibility.vehicleMatches(ids, run.vehicle)
            : Promise.resolve(null),
        ]);
        for (const c of fresh) {
          exclude.add(c.captainId);
          if ((counts.get(c.captainId) ?? 0) < this.config.maxOffersPerCaptain && !busy.has(c.captainId) && (!vehicles || vehicles.has(c.captainId)))
            eligible.push(c);
        }
      }
      this.metrics.filterMs.record(ms(t1));
      if (!res.complete) break;
      // Not saturated: every captain within the radius has been examined.
      if (eligible.length >= need || res.found.length < limit) break;
      if (examined >= this.config.maxCandidateScan) {
        this.metrics.counters.candidateScanExhausted++;
        complete = eligible.length > 0; // some found: usable; none found: do not claim "no captain"
        break;
      }
      this.metrics.counters.saturatedRequeries++;
      limit = Math.min(limit * 4, this.config.maxCandidateScan - examined);
    }
    // Nearest first (straight-line distance; not road ETA), fresher fix wins ties.
    eligible.sort((a, b) => a.distanceM - b.distanceM || b.lastUpdateAt - a.lastUpdateAt);
    return { list: eligible, complete };
  }

  /**
   * Offers the trip to up to `want` candidates, nearest first. The store
   * admits a captain atomically (not offered this trip before, below
   * maxOffersPerCaptain open offers), so concurrent orders cannot exceed the
   * per-captain limit; refused captains are skipped for the next ones.
   */
  private async offer(run: Run, candidates: NearbyCaptain[], want: number): Promise<number> {
    let sent = 0;
    let idx = 0;
    const expiresAt = this.now() + this.config.offerTimeoutMs;
    while (idx < candidates.length && !run.closed) {
      const slots = Math.min(
        want - sent,
        this.config.maxPendingPerTrip - run.open.size,
        this.config.maxOffersPerTrip - run.offeredIds.size,
      );
      if (slots <= 0) break;
      const picked = candidates.slice(idx, idx + slots).map((c) => c.captainId);
      idx += picked.length;
      const t0 = process.hrtime.bigint();
      const added = await this.store.addOffers(run.tripId, picked, expiresAt, this.config.maxOffersPerCaptain, run.owner);
      this.metrics.offerMs.record(ms(t0));
      if (added === null) {
        // Fenced out: another worker owns this trip's distribution now.
        await this.finish(run, 'lease_lost');
        break;
      }
      if (!added.length) continue;
      if (run.closed) {
        await this.store.endOffers(run.tripId, added);
        break;
      }
      for (const id of added) {
        run.offeredIds.add(id);
        run.open.add(id);
      }
      sent += added.length;
      this.metrics.counters.offers += added.length;
      this.send(added.map(userRoom), 'trip:new', { ...run.payload, offer: { expiresAt, wave: run.wave } }, added.length);
    }
    return sent;
  }

  private async finish(run: Run, reason: 'no_drivers' | 'search_incomplete' | 'closed' | 'assigned' | 'lease_lost') {
    if (run.closed) return;
    run.closed = true;
    if (run.timer) clearTimeout(run.timer);
    this.runs.delete(run.tripId);
    if (reason === 'lease_lost') {
      // Not ours any more: no events, no cleanup of state the new owner uses.
      this.metrics.counters.leaseLost++;
      return;
    }
    if (reason === 'no_drivers' || reason === 'search_incomplete') {
      const info = { tripId: run.tripId, searchedRadiusKm: Math.round(run.radiusM / 100) / 10, waves: run.wave - 1 };
      if (reason === 'no_drivers') {
        this.metrics.counters.noDrivers++;
        this.send(userRoom(run.riderId), 'trip:no_drivers', info, 1);
      } else {
        // The search was cut short by a budget: say so instead of "no captain".
        this.metrics.counters.searchIncompleteResults++;
        this.send(userRoom(run.riderId), 'trip:search_incomplete', { ...info, reason: 'search_budget' }, 1);
      }
      const open = [...run.open];
      run.open.clear();
      await this.store.endOffers(run.tripId, open).catch(() => undefined);
      await this.store.release(run.tripId, run.owner).catch(() => undefined);
    }
  }

  // ------------------------------------------------------------------ captain actions

  /** trip:decline: the captain passes; the slot goes to the next candidate. */
  async decline(tripId: string, captainId: string): Promise<boolean> {
    if (!(await this.store.hasOpenOffer(tripId, captainId, this.now()))) return false;
    this.metrics.counters.declines++;
    await this.store.endOffers(tripId, [captainId]);
    const run = this.runs.get(tripId);
    if (run && !run.closed) {
      run.open.delete(captainId);
      if (!(await this.store.renew(run.tripId, run.owner, this.config.leaseTtlMs))) {
        await this.finish(run, 'lease_lost');
        return true;
      }
      const { list } = await this.findCandidates(run, run.radiusM, 1);
      await this.offer(run, list, 1);
    }
    return true;
  }

  /** Re-sends still-open offers to a captain that (re)connected. */
  async onCaptainConnected(captainId: string, deliver: (event: string, payload: unknown) => void) {
    const open = await this.store.openOffersOf(captainId, this.now()).catch(() => []);
    if (!open.length) return 0;
    const trips = await this.eligibility.openTrips(open.map((o) => o.tripId));
    const exp = new Map(open.map((o) => [o.tripId, o.expiresAt]));
    for (const t of trips) {
      deliver('trip:new', { ...tripNewPayload(t), offer: { expiresAt: exp.get(String(t._id)), redelivered: true } });
      this.metrics.counters.redeliveredOffers++;
      this.metrics.counters.messages++;
    }
    return trips.length;
  }

  // ------------------------------------------------------------------ trip closed elsewhere

  /** Called after a successful accept: tells the other offered captains the trip is gone. */
  async onTripAssigned(tripId: string, driverId: string) {
    this.metrics.counters.assigned++;
    const run = this.runs.get(tripId);
    if (run) await this.finish(run, 'assigned');
    const offered = new Set<string>([...(await this.store.clearTrip(tripId).catch(() => [])), ...(run?.offeredIds ?? [])]);
    offered.delete(driverId);
    if (offered.size) this.send([...offered].map(userRoom), 'trip:taken', { tripId }, offered.size);
  }

  /**
   * Called after the rider cancels. Trips distributed by waves notify only
   * the captains that were offered them; others (legacy / scheduled
   * broadcast) keep today's drivers:online notification.
   */
  async notifyCancelled(tripId: string, payload: Record<string, unknown>) {
    this.metrics.counters.cancelled++;
    const run = this.runs.get(tripId);
    if (run) await this.finish(run, 'closed');
    const offered = new Set<string>([...(await this.store.clearTrip(tripId).catch(() => [])), ...(run?.offeredIds ?? [])]);
    if (offered.size || run) {
      if (offered.size) this.send([...offered].map(userRoom), 'trip:cancelled', payload, offered.size);
      return;
    }
    this.send(DRIVERS_ONLINE_ROOM, 'trip:cancelled', payload, this.emitter.localRoomSize(DRIVERS_ONLINE_ROOM));
  }

  /** Trip closed by other means (status update, deletion): stop distributing it. */
  async onTripClosed(tripId: string) {
    const run = this.runs.get(tripId);
    if (run) await this.finish(run, 'closed');
    const offered = await this.store.clearTrip(tripId).catch(() => []);
    if (offered.length) this.send(offered.map(userRoom), 'trip:offer:expired', { tripId, reason: 'closed' }, offered.length);
  }
}
