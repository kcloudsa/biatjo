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

  snapshot() {
    return {
      counters: { ...this.counters },
      searchMs: this.searchMs.percentiles([50, 95, 99]),
      filterMs: this.filterMs.percentiles([50, 95, 99]),
      dispatchMs: this.dispatchMs.percentiles([50, 95, 99]),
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
    this.emitter.emit(rooms, event, payload);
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

  /** Today's behaviour (moved from the socket and HTTP handlers, unchanged). */
  private async distributeLegacy(trip: DispatchTrip) {
    this.metrics.counters.legacyRequests++;
    const driversOnline = this.emitter.localRoomSize(DRIVERS_ONLINE_ROOM);
    this.send(DRIVERS_ONLINE_ROOM, 'trip:new', tripNewPayload(trip), driversOnline);

    const pickupPoint = { type: 'Point', coordinates: [trip.pickup.lng, trip.pickup.lat] };
    const maxRadiusKm = 50;
    const stepKm = 0.5;
    let radiusKm = stepKm;
    let nearbyDrivers: any[] = [];
    while (radiusKm <= maxRadiusKm && nearbyDrivers.length === 0) {
      this.metrics.counters.legacyMongoQueries++;
      nearbyDrivers = await Driver.find({
        online: true,
        location: { $near: { $geometry: pickupPoint, $maxDistance: radiusKm * 1000 } },
      });
      if (nearbyDrivers.length === 0) radiusKm += stepKm;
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
    const lockTtl = this.config.offerTimeoutMs * (this.config.maxWaves + 2);
    const owner = `${this.owner}:${randomUUID().slice(0, 8)}`;
    if (this.runs.has(tripId) || !(await this.store.claim(tripId, owner, lockTtl))) {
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
        await this.finish(run, 'no_drivers');
        return 0;
      }
      this.metrics.counters.waves++;
      run.radiusM = waveRadiusM(this.config, run.wave);
      const candidates = await this.findCandidates(run, run.radiusM);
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
      this.onTimeout(run).catch((err) => console.error('dispatch wave error', err));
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

  /** Spatial search + eligibility filters. Never scans all captains; ≤ 1 MongoDB query per filter. */
  private async findCandidates(run: Run, radiusM: number): Promise<NearbyCaptain[]> {
    const t0 = process.hrtime.bigint();
    let found: NearbyCaptain[];
    try {
      if (!this.location) throw new Error('no location runtime');
      found = (
        await this.location.service.findNearby({
          lat: run.lat,
          lng: run.lng,
          radiusM,
          initialRadiusM: Math.min(this.config.initialRadiusM, radiusM),
          limit: this.config.searchLimit,
          availableOnly: true, // Redis availability: excludes RESERVED / ON_TRIP (fast filter)
        })
      ).captains;
    } catch {
      // Redis unavailable / timed out: one bounded MongoDB geo query on the
      // 30 s snapshots instead (degraded, never a full scan).
      this.metrics.counters.degradedSearch++;
      found = await this.eligibility.nearbyFromSnapshots(run.lat, run.lng, radiusM, this.config.searchLimit, this.config.fallbackMaxAgeMs);
    }
    this.metrics.searchMs.record(ms(t0));

    const t1 = process.hrtime.bigint();
    let list = found.filter((c) => c.captainId && c.captainId !== run.riderId && !run.offeredIds.has(c.captainId) && c.distanceM <= radiusM);
    if (list.length) {
      const ids = list.map((c) => c.captainId);
      const [counts, busy, vehicles] = await Promise.all([
        this.store.openOfferCounts(ids, this.now()).catch(() => new Map<string, number>()),
        this.eligibility.busyCaptains(ids),
        this.config.matchVehicle && (run.vehicle.carKind || run.vehicle.transportType !== undefined)
          ? this.eligibility.vehicleMatches(ids, run.vehicle)
          : Promise.resolve(null),
      ]);
      list = list.filter(
        (c) =>
          (counts.get(c.captainId) ?? 0) < this.config.maxOffersPerCaptain &&
          !busy.has(c.captainId) &&
          (!vehicles || vehicles.has(c.captainId)),
      );
    }
    // Nearest first (straight-line distance; not road ETA), fresher fix wins ties.
    list.sort((a, b) => a.distanceM - b.distanceM || b.lastUpdateAt - a.lastUpdateAt);
    this.metrics.filterMs.record(ms(t1));
    return list;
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
      const added = await this.store.addOffers(run.tripId, picked, expiresAt, this.config.maxOffersPerCaptain);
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

  private async finish(run: Run, reason: 'no_drivers' | 'closed' | 'assigned') {
    if (run.closed) return;
    run.closed = true;
    if (run.timer) clearTimeout(run.timer);
    this.runs.delete(run.tripId);
    if (reason === 'no_drivers') {
      this.metrics.counters.noDrivers++;
      this.send(
        userRoom(run.riderId),
        'trip:no_drivers',
        { tripId: run.tripId, searchedRadiusKm: Math.round(run.radiusM / 100) / 10, waves: run.wave - 1 },
        1,
      );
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
      const candidates = await this.findCandidates(run, run.radiusM);
      await this.offer(run, candidates, 1);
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
