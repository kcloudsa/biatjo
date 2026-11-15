import { BoundedMap, TokenBucketLimiter } from './bounded';
import type { LocationConfig } from './config';
import { cellFor } from './geo';
import type { LocationMetrics } from './metrics';
import { findNearby } from './nearbySearch';
import { SnapshotPersister } from './persister';
import type { ActiveTripInfo, LocationSink } from './sink';
import type { LocationStore } from './store/LocationStore';
import type { AvailabilityState, LocationFix, NearbyQuery, NearbyResult } from './types';
import { validateLocationPayload, type RawLocationPayload } from './validation';

/** Socket.IO fan-out, injected so the service does not depend on a live server. */
export interface LocationEmitter {
  toRoom(room: string, event: string, payload: unknown): void;
  toAll(event: string, payload: unknown): void;
}

/** Trusted identity of the caller (already checked against socket.data). */
export interface CaptainSession {
  captainId: string;
  /** instanceId:socketId */
  sessionId: string;
  /** False once the socket has disconnected; late packets are dropped. */
  isConnected: () => boolean;
}

export interface LocationAck {
  success: boolean;
  error?: string;
  code?: string;
  ignored?: boolean;
  reason?: string;
  degraded?: boolean;
  driver?: unknown;
}

interface Job {
  session: CaptainSession;
  raw: RawLocationPayload;
  tripId: string | null;
  receivedAt: number;
  resolve?: (ack: LocationAck) => void;
}

interface Slot {
  next?: Job;
}

/** Ordering time of a raw packet: device ts (ms or s) if valid, else receive time. */
const jobTime = (j: Job): number => {
  const t = j.raw.ts;
  const n = typeof t === 'string' && t.trim() !== '' ? Number(t) : t;
  if (typeof n === 'number' && Number.isFinite(n) && n > 0) return n < 1e12 ? n * 1000 : n;
  return j.receivedAt;
};

/** True when `a` should replace `b` as the pending update (same rules as the store). */
const isNewerJob = (a: Job, b: Job): boolean => {
  if (a.session.sessionId === b.session.sessionId && typeof a.raw.seq === 'number' && typeof b.raw.seq === 'number')
    return a.raw.seq > b.raw.seq;
  return jobTime(a) >= jobTime(b);
};

const userRoom = (id: string) => `user:${id}`;
const tripRoom = (id: string) => `trip:${id}`;

/** Minimal driver view sent to clients instead of a full Mongoose document. */
export const driverDto = (captainId: string, lat: number, lng: number, at: number, online = true) => ({
  driverId: captainId,
  online,
  lastLocation: { lat, lng, updatedAt: new Date(at).toISOString() },
  location: { type: 'Point', coordinates: [lng, lat] },
});

export interface LocationServiceDeps {
  store: LocationStore;
  sink: LocationSink;
  config: LocationConfig;
  metrics: LocationMetrics;
  emitter: LocationEmitter;
  now?: () => number;
}

/**
 * Captain location pipeline:
 *   socket packet → rate limit → per-captain coalescing → validation →
 *   (trip authorization, cached) → atomic store update (Redis Lua) →
 *   coalesced snapshot to MongoDB (async) → targeted emits.
 *
 * The hot path performs no database writes and no filesystem I/O. MongoDB is
 * read only on cache misses (trip authorization every tripAuthTtlMs, Redis
 * state rebuild after a restart).
 */
export class LocationService {
  readonly store: LocationStore;
  readonly metrics: LocationMetrics;
  readonly persister: SnapshotPersister;
  private readonly sink: LocationSink;
  private readonly cfg: LocationConfig;
  private readonly emitter: LocationEmitter;
  private readonly now: () => number;

  private readonly limiter: TokenBucketLimiter;
  private readonly slots = new Map<string, Slot>();
  private inFlight = 0;
  private readonly tripAuth: BoundedMap<string, ActiveTripInfo | null>;
  private readonly tripLastEmit: BoundedMap<string, number>;
  private readonly tripLastHistory: BoundedMap<string, number>;
  private readonly dutyMisses: BoundedMap<string, boolean>;
  private timers: NodeJS.Timeout[] = [];
  private sweeping = false;
  private stopped = false;

  constructor(deps: LocationServiceDeps) {
    this.store = deps.store;
    this.sink = deps.sink;
    this.cfg = deps.config;
    this.metrics = deps.metrics;
    this.emitter = deps.emitter;
    this.now = deps.now ?? Date.now;
    const cap = this.cfg.maxTrackedCaptains;
    this.limiter = new TokenBucketLimiter(this.cfg.ratePerSec, this.cfg.rateBurst, cap);
    this.tripAuth = new BoundedMap(cap);
    this.tripLastEmit = new BoundedMap(cap);
    this.tripLastHistory = new BoundedMap(cap);
    this.dutyMisses = new BoundedMap(cap);
    this.persister = new SnapshotPersister(this.sink, this.cfg, this.metrics);
  }

  /** Sizes of every in-process structure (memory-growth tests). */
  internalSizes() {
    return {
      slots: this.slots.size,
      inFlight: this.inFlight,
      limiter: this.limiter.size,
      tripAuth: this.tripAuth.size,
      tripLastEmit: this.tripLastEmit.size,
      tripLastHistory: this.tripLastHistory.size,
      dutyMisses: this.dutyMisses.size,
      persisterPending: this.persister.pendingCount,
    };
  }

  // ------------------------------------------------------------------ lifecycle

  start(): void {
    this.metrics.startEventLoopMonitor();
    const every = (ms: number, fn: () => Promise<unknown>) => {
      if (ms <= 0) return;
      const t = setInterval(() => {
        fn().catch(() => undefined);
      }, ms);
      t.unref();
      this.timers.push(t);
    };
    every(this.cfg.sweepIntervalMs, () => this.sweepOnce());
    every(this.cfg.persistIntervalMs, () => this.persister.flush());
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.timers.forEach(clearInterval);
    this.timers = [];
    this.metrics.stopEventLoopMonitor();
    await this.persister.flush().catch(() => undefined);
  }

  // ------------------------------------------------------------------ ingest

  /**
   * Entry point for driver:location (tripId = null) and trip:location.
   * At most one update per captain is processed at a time; while one is in
   * flight only the newest waiting packet is kept (older ones are acked as
   * SUPERSEDED), so a slow store cannot build an unbounded queue.
   */
  ingest(session: CaptainSession, raw: RawLocationPayload, tripId: string | null = null): Promise<LocationAck> {
    const receivedAt = this.now();
    this.metrics.inc('received');
    const id = session.captainId;

    if (!this.limiter.take(id, receivedAt)) {
      this.metrics.inc('rateLimited');
      return Promise.resolve({ success: false, error: 'Too many location updates', code: 'RATE_LIMITED' });
    }

    const job: Job = { session, raw, tripId, receivedAt };
    const slot = this.slots.get(id);
    if (slot) {
      const superseded: LocationAck = { success: true, ignored: true, reason: 'SUPERSEDED' };
      // Keep the newer of the waiting packet and this one (by seq / device time),
      // not simply the last to arrive: packets can arrive out of order.
      if (slot.next && !isNewerJob(job, slot.next)) {
        this.metrics.inc('superseded');
        return Promise.resolve(superseded);
      }
      if (slot.next?.resolve) {
        this.metrics.inc('superseded');
        slot.next.resolve(superseded);
      }
      return new Promise((resolve) => {
        job.resolve = resolve;
        slot.next = job;
      });
    }
    if (this.inFlight >= this.cfg.maxInFlight) {
      this.metrics.inc('overloaded');
      return Promise.resolve({ success: false, error: 'Server busy, location dropped', code: 'OVERLOADED' });
    }
    const newSlot: Slot = {};
    this.slots.set(id, newSlot);
    this.inFlight++;
    return this.process(job).then((ack) => {
      void this.drain(id, newSlot);
      return ack;
    });
  }

  private async drain(id: string, slot: Slot): Promise<void> {
    try {
      while (slot.next) {
        const job = slot.next;
        slot.next = undefined;
        const ack = await this.process(job);
        job.resolve?.(ack);
      }
    } finally {
      this.slots.delete(id);
      this.inFlight--;
    }
  }

  private async process(job: Job): Promise<LocationAck> {
    try {
      return await this.processUnsafe(job);
    } catch (err) {
      this.metrics.inc('storeErrors');
      return { success: false, error: 'Internal server error' };
    } finally {
      this.metrics.ingestLatencyMs.record(this.now() - job.receivedAt);
    }
  }

  private async processUnsafe(job: Job): Promise<LocationAck> {
    const { session, tripId } = job;
    const id = session.captainId;
    if (!session.isConnected()) {
      this.metrics.inc('droppedDisconnected');
      return { success: true, ignored: true, reason: 'DISCONNECTED' };
    }
    const now = this.now();
    const v = validateLocationPayload({ ...job.raw, driverId: id }, now, this.cfg);
    if (!v.ok) {
      this.metrics.inc('invalid');
      return { success: false, error: v.message, code: v.error };
    }
    const { lat, lng, ts, seq } = v.value;

    let trip: ActiveTripInfo | null = null;
    if (tripId) {
      trip = await this.activeTrip(tripId, id, now);
      if (!trip) {
        this.metrics.inc('unauthorized');
        return {
          success: false,
          error: 'Trip not found, not assigned to this driver, or not active',
          code: 'NOT_ALLOWED',
        };
      }
    }

    const fix: LocationFix = {
      captainId: id,
      lat,
      lng,
      cell: cellFor(lat, lng, this.cfg.h3Resolution),
      ts,
      seq,
      serverReceivedAt: now,
      sessionId: session.sessionId,
    };

    let degraded = false;
    try {
      let res = await this.store.update(fix);
      if (res.outcome === 'NO_STATE') res = await this.hydrate(fix, now);
      switch (res.outcome) {
        case 'OK':
          break;
        case 'NOT_ONLINE':
          this.metrics.inc('notOnline');
          return { success: false, error: 'Driver not online', code: 'NOT_ONLINE' };
        case 'DUPLICATE':
          this.metrics.inc('duplicate');
          return { success: true, ignored: true, reason: 'DUPLICATE' };
        case 'STALE':
          this.metrics.inc('stale');
          return { success: true, ignored: true, reason: 'STALE' };
        case 'IMPLAUSIBLE':
          this.metrics.inc('implausible');
          return { success: true, ignored: true, reason: 'IMPLAUSIBLE' };
        default:
          this.metrics.inc('notOnline');
          return { success: false, error: 'Driver not found', code: 'NOT_ONLINE' };
      }
    } catch {
      // Redis unreachable/timeout: keep serving the trip room and the durable
      // snapshot; the spatial index catches up with the next packet.
      this.metrics.inc('storeErrors');
      this.metrics.inc('degraded');
      degraded = true;
    }

    this.metrics.inc('accepted');
    this.persister.record({ captainId: id, lat, lng, receivedAt: now });
    const dto = driverDto(id, lat, lng, now);

    if (trip) this.emitTrip(trip, id, lat, lng, seq, now);
    else this.emitDriverLocation(id, dto, now);

    return degraded ? { success: true, degraded: true, driver: dto } : { success: true, driver: dto };
  }

  /** Redis lost the record (restart/eviction): rebuild it from MongoDB once. */
  private async hydrate(fix: LocationFix, now: number) {
    if (this.dutyMisses.get(fix.captainId, now)) return { outcome: 'NOT_ONLINE' as const };
    this.metrics.inc('hydrations');
    this.metrics.inc('mongoReads');
    const duty = await this.sink.loadDriverDuty(fix.captainId);
    if (!duty.online) {
      this.dutyMisses.set(fix.captainId, true, 10_000, now);
      return { outcome: 'NOT_ONLINE' as const };
    }
    await this.store.setOnline(fix);
    return { outcome: 'OK' as const };
  }

  private async activeTrip(tripId: string, captainId: string, now: number): Promise<ActiveTripInfo | null> {
    const key = `${captainId}:${tripId}`;
    const cached = this.tripAuth.get(key, now);
    if (cached !== undefined) return cached;
    this.metrics.inc('mongoReads');
    const info = await this.sink.findActiveTrip(tripId, captainId);
    this.tripAuth.set(key, info, info ? this.cfg.tripAuthTtlMs : this.cfg.tripAuthNegativeTtlMs, now);
    return info;
  }

  private emitDriverLocation(id: string, dto: ReturnType<typeof driverDto>, now: number) {
    const payload = { success: true, driver: dto, updatedAt: new Date(now) };
    if (this.cfg.broadcastMode === 'legacy') {
      this.metrics.inc('globalEmits');
      this.emitter.toAll('driver:location:update', payload);
    } else if (this.cfg.selfEcho) {
      this.emitter.toRoom(userRoom(id), 'driver:location:update', payload);
    }
  }

  private emitTrip(trip: ActiveTripInfo, driverId: string, lat: number, lng: number, seq: number | null, now: number) {
    const last = this.tripLastEmit.get(trip.tripId, now);
    if (last === undefined || now - last >= this.cfg.tripEmitMinIntervalMs) {
      this.tripLastEmit.set(trip.tripId, now, 60_000, now);
      this.metrics.inc('tripEmits');
      const point = { lat, lng, updatedAt: new Date(now) };
      this.emitter.toRoom(tripRoom(trip.tripId), 'trip:location:update', {
        // `trip` keeps the legacy key with a minimal projection (no allLocations).
        trip: {
          _id: trip.tripId,
          driverId,
          riderId: trip.riderId,
          status: trip.status,
          lastDriverLocation: point,
        },
        tripId: trip.tripId,
        driverId,
        lat,
        lng,
        seq,
        updatedAt: point.updatedAt,
      });
    } else {
      this.metrics.inc('tripEmitsThrottled');
    }
    this.recordTripHistory(trip, driverId, lat, lng, now);
  }

  /** Sampled, asynchronous breadcrumb write; never awaited by the hot path. */
  private recordTripHistory(trip: ActiveTripInfo, driverId: string, lat: number, lng: number, now: number) {
    const mode = this.cfg.tripHistoryMode;
    if (mode !== 'all') {
      const last = this.tripLastHistory.get(trip.tripId, now);
      if (last !== undefined && now - last < this.cfg.tripHistorySampleMs) return;
    }
    this.tripLastHistory.set(trip.tripId, now, Math.max(this.cfg.tripHistorySampleMs * 4, 60_000), now);
    this.metrics.inc('mongoTripWrites');
    this.sink
      .writeTripPoint(trip.tripId, driverId, { lat, lng, updatedAt: new Date(now) }, mode !== 'off', this.cfg.tripHistoryMaxPoints)
      .then((stillActive) => {
        if (!stillActive) this.tripAuth.delete(`${driverId}:${trip.tripId}`);
      })
      .catch(() => this.metrics.inc('persistErrors'));
  }

  // ------------------------------------------------------------------ duty

  /** driver:online / driver:offline (rare events: these do write MongoDB). */
  async setDuty(
    session: CaptainSession,
    online: boolean,
    raw: RawLocationPayload,
    accountRole: string | undefined,
  ): Promise<LocationAck> {
    const id = session.captainId;
    const now = this.now();
    const v = validateLocationPayload({ ...raw, driverId: id }, now, this.cfg);
    if (!v.ok) return { success: false, error: v.message, code: v.error };
    const role = accountRole ?? (await this.sink.getUserRole(id));
    if (role === null) return { success: false, error: 'Driver not found' };
    if (role !== 'driver') return { success: false, error: 'User is not a driver', code: 'NOT_ALLOWED' };

    const { lat, lng, ts, seq } = v.value;
    const driver = await this.sink.setDuty(id, online, lat, lng, new Date(now));
    if (!driver) return { success: false, error: 'Driver not found' };
    this.dutyMisses.delete(id);

    let degraded = false;
    try {
      if (online) {
        await this.store.setOnline({
          captainId: id,
          lat,
          lng,
          cell: cellFor(lat, lng, this.cfg.h3Resolution),
          ts,
          seq,
          serverReceivedAt: now,
          sessionId: session.sessionId,
        });
      } else {
        await this.store.setOffline(id);
      }
    } catch {
      this.metrics.inc('storeErrors');
      degraded = true;
    }

    const event = online ? 'driver:online' : 'driver:offline';
    const payload = { driverId: id, lat, lng, updatedAt: new Date(now) };
    if (this.cfg.broadcastMode === 'legacy') {
      this.metrics.inc('globalEmits');
      this.emitter.toAll(event, payload);
    } else {
      this.emitter.toRoom(userRoom(id), event, payload);
    }
    return degraded ? { success: true, degraded: true, driver } : { success: true, driver };
  }

  /** Socket closed: drop the session; unindex the captain if it was the last live one. */
  async endSession(session: CaptainSession): Promise<void> {
    try {
      await this.store.endSession(session.captainId, session.sessionId, this.now());
    } catch {
      this.metrics.inc('sessionEndErrors');
    }
  }

  setAvailability(captainId: string, state: AvailabilityState): Promise<boolean> {
    return this.store.setAvailability(captainId, state);
  }

  async findNearby(query: NearbyQuery): Promise<NearbyResult> {
    const t0 = process.hrtime.bigint();
    const res = await findNearby(this.store, query, {
      h3Resolution: this.cfg.h3Resolution,
      staleAfterMs: this.cfg.staleAfterMs,
      now: this.now(),
      coarseResolution: this.cfg.searchCoarseResolution,
      fineCellBudget: this.cfg.searchFineCellBudget,
      maxCells: this.cfg.searchMaxCells,
      timeoutMs: this.cfg.searchTimeoutMs,
    });
    this.metrics.inc('searches');
    this.metrics.searchLatencyMs.record(Number(process.hrtime.bigint() - t0) / 1e6);
    return res;
  }

  // ------------------------------------------------------------------ maintenance

  /**
   * Presence sweep + housekeeping. Safe to run on every instance at once: the
   * store sweep is atomic, so each captain is reported by exactly one caller.
   */
  async sweepOnce(): Promise<void> {
    if (this.sweeping) return;
    this.sweeping = true;
    try {
      const now = this.now();
      const res = await this.store.sweep(now);
      this.metrics.inc('sweepUnindexed', res.unindexed.length);
      this.metrics.inc('sweepOfflined', res.offlined.length);
      if (res.offlined.length) {
        await this.sink
          .markOffline(res.offlined, new Date(now - this.cfg.offlineAfterMs))
          .catch(() => this.metrics.inc('persistErrors'));
        if (this.cfg.broadcastMode === 'legacy') {
          for (const id of res.offlined) this.emitter.toAll('driver:offline', { driverId: id, updatedAt: new Date(now) });
        }
      }
      this.limiter.prune(now);
      this.tripAuth.prune(now);
      this.tripLastEmit.prune(now);
      this.tripLastHistory.prune(now);
      this.dutyMisses.prune(now);
    } catch {
      this.metrics.inc('sweepErrors');
    } finally {
      this.sweeping = false;
    }
  }
}
