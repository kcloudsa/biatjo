import type Redis from 'ioredis';

/**
 * Ephemeral distribution state: which captains were offered a trip, which
 * offers are still open per captain, and a per-trip lock so a trip is only
 * distributed once. It is an eligibility/dedup aid, NEVER the authority for
 * trip ownership: assignment is decided only by the conditional MongoDB claim
 * in the accept handlers.
 */
export interface DispatchStore {
  readonly kind: 'redis' | 'memory' | 'fallback';
  /** Acquire the distribution lock of a trip (false = already being distributed). */
  claim(tripId: string, owner: string, ttlMs: number): Promise<boolean>;
  release(tripId: string, owner: string): Promise<void>;
  /**
   * Records open offers, atomically per captain: a captain is added only if
   * this trip was never offered to them AND they hold fewer than
   * `maxPerCaptain` open offers. Returns the captains actually offered.
   */
  addOffers(tripId: string, captainIds: string[], expiresAt: number, maxPerCaptain: number): Promise<string[]>;
  /** Closes open offers (decline / timeout / trip closed). */
  endOffers(tripId: string, captainIds: string[]): Promise<void>;
  /** Every captain ever offered this trip. */
  offered(tripId: string): Promise<string[]>;
  /** Number of open (unexpired) offers per captain. */
  openOfferCounts(captainIds: string[], now: number): Promise<Map<string, number>>;
  /** Open offers of one captain (for redelivery after reconnect). */
  openOffersOf(captainId: string, now: number): Promise<{ tripId: string; expiresAt: number }[]>;
  hasOpenOffer(tripId: string, captainId: string, now: number): Promise<boolean>;
  /** Forgets a finished trip; returns the captains that had been offered it. */
  clearTrip(tripId: string): Promise<string[]>;
}

/** How long per-trip keys survive in the store after the last write. */
const TRIP_TTL_MS = 60 * 60_000;

/**
 * Atomic offer insert (Redis). KEYS[1] = offered set of the trip.
 * ARGV: capPrefix, tripId, expiresAt, now, maxPerCaptain, ttlMs, ids...
 * Single Redis primary (keys derived in the script; Cluster needs hash tags).
 */
const ADD_OFFERS_LUA = `
local added = {}
for i = 7, #ARGV do
  local id = ARGV[i]
  local ck = ARGV[1] .. id
  redis.call('ZREMRANGEBYSCORE', ck, '-inf', ARGV[4])
  if redis.call('SISMEMBER', KEYS[1], id) == 0 and redis.call('ZCARD', ck) < tonumber(ARGV[5]) then
    redis.call('SADD', KEYS[1], id)
    redis.call('ZADD', ck, ARGV[3], ARGV[2])
    redis.call('PEXPIRE', ck, ARGV[6])
    added[#added + 1] = id
  end
end
redis.call('PEXPIRE', KEYS[1], ARGV[6])
return added
`;

export class MemoryDispatchStore implements DispatchStore {
  readonly kind: 'memory' | 'fallback' = 'memory';
  private readonly locks = new Map<string, { owner: string; exp: number }>();
  private readonly offeredSets = new Map<string, { ids: Set<string>; exp: number }>();
  private readonly open = new Map<string, Map<string, number>>(); // captain -> trip -> expiresAt

  constructor(private readonly now: () => number = Date.now) {}

  sizes() {
    return { locks: this.locks.size, trips: this.offeredSets.size, captains: this.open.size };
  }

  async claim(tripId: string, owner: string, ttlMs: number) {
    const l = this.locks.get(tripId);
    if (l && l.exp > this.now() && l.owner !== owner) return false;
    this.locks.set(tripId, { owner, exp: this.now() + ttlMs });
    return true;
  }

  async release(tripId: string, owner: string) {
    if (this.locks.get(tripId)?.owner === owner) this.locks.delete(tripId);
  }

  async addOffers(tripId: string, ids: string[], expiresAt: number, maxPerCaptain: number) {
    let s = this.offeredSets.get(tripId);
    if (!s) this.offeredSets.set(tripId, (s = { ids: new Set(), exp: 0 }));
    s.exp = this.now() + TRIP_TTL_MS;
    const added: string[] = [];
    const now = this.now();
    for (const id of ids) {
      if (s.ids.has(id)) continue;
      if ((this.prune(id, now)?.size ?? 0) >= maxPerCaptain) continue; // RESERVED by another offer
      s.ids.add(id);
      added.push(id);
      let m = this.open.get(id);
      if (!m) this.open.set(id, (m = new Map()));
      m.set(tripId, expiresAt);
    }
    return added;
  }

  async endOffers(tripId: string, ids: string[]) {
    for (const id of ids) {
      const m = this.open.get(id);
      if (!m) continue;
      m.delete(tripId);
      if (m.size === 0) this.open.delete(id);
    }
  }

  async offered(tripId: string) {
    return [...(this.offeredSets.get(tripId)?.ids ?? [])];
  }

  private prune(id: string, now: number) {
    const m = this.open.get(id);
    if (!m) return undefined;
    for (const [t, exp] of m) if (exp <= now) m.delete(t);
    if (m.size === 0) {
      this.open.delete(id);
      return undefined;
    }
    return m;
  }

  async openOfferCounts(ids: string[], now: number) {
    const out = new Map<string, number>();
    for (const id of ids) out.set(id, this.prune(id, now)?.size ?? 0);
    return out;
  }

  async openOffersOf(id: string, now: number) {
    return [...(this.prune(id, now)?.entries() ?? [])].map(([tripId, expiresAt]) => ({ tripId, expiresAt }));
  }

  async hasOpenOffer(tripId: string, id: string, now: number) {
    return !!this.prune(id, now)?.has(tripId);
  }

  async clearTrip(tripId: string) {
    const ids = await this.offered(tripId);
    await this.endOffers(tripId, ids);
    this.offeredSets.delete(tripId);
    this.locks.delete(tripId);
    return ids;
  }

  /** Drops expired locks, offers and old trips (bounded memory). */
  sweep(now = this.now()) {
    for (const [t, l] of this.locks) if (l.exp <= now) this.locks.delete(t);
    for (const [t, s] of this.offeredSets) if (s.exp <= now) this.offeredSets.delete(t);
    for (const id of [...this.open.keys()]) this.prune(id, now);
  }
}

/**
 * Redis implementation (shared by all instances). Keys:
 *   <p>lock:<trip>      SET NX PX  distribution lock
 *   <p>offered:<trip>   SET        captains ever offered (TTL 1 h)
 *   <p>cap:<captain>    ZSET       trip -> offer expiry (open offers)
 */
export class RedisDispatchStore implements DispatchStore {
  readonly kind = 'redis' as const;
  constructor(
    private readonly r: Redis,
    private readonly p = 'dsp:',
  ) {}

  async claim(tripId: string, owner: string, ttlMs: number) {
    const key = `${this.p}lock:${tripId}`;
    if ((await this.r.set(key, owner, 'PX', ttlMs, 'NX')) === 'OK') return true;
    if ((await this.r.get(key)) === owner) {
      await this.r.pexpire(key, ttlMs);
      return true;
    }
    return false;
  }

  async release(tripId: string, owner: string) {
    const key = `${this.p}lock:${tripId}`;
    if ((await this.r.get(key)) === owner) await this.r.del(key);
  }

  async addOffers(tripId: string, ids: string[], expiresAt: number, maxPerCaptain: number) {
    if (!ids.length) return [];
    const r = this.r as Redis & { dspAddOffers?: (...a: (string | number)[]) => Promise<string[]> };
    if (!r.dspAddOffers) r.defineCommand('dspAddOffers', { numberOfKeys: 1, lua: ADD_OFFERS_LUA });
    return r.dspAddOffers!(
      `${this.p}offered:${tripId}`,
      `${this.p}cap:`,
      tripId,
      expiresAt,
      Date.now(),
      maxPerCaptain,
      TRIP_TTL_MS,
      ...ids,
    );
  }

  async endOffers(tripId: string, ids: string[]) {
    if (!ids.length) return;
    const pipe = this.r.pipeline();
    for (const id of ids) pipe.zrem(`${this.p}cap:${id}`, tripId);
    await pipe.exec();
  }

  async offered(tripId: string) {
    return this.r.smembers(`${this.p}offered:${tripId}`);
  }

  async openOfferCounts(ids: string[], now: number) {
    const out = new Map<string, number>();
    if (!ids.length) return out;
    const pipe = this.r.pipeline();
    for (const id of ids) {
      pipe.zremrangebyscore(`${this.p}cap:${id}`, '-inf', now);
      pipe.zcard(`${this.p}cap:${id}`);
    }
    const res = (await pipe.exec()) ?? [];
    ids.forEach((id, i) => out.set(id, Number(res[i * 2 + 1]?.[1] ?? 0)));
    return out;
  }

  async openOffersOf(id: string, now: number) {
    const flat = await this.r.zrangebyscore(`${this.p}cap:${id}`, `(${now}`, '+inf', 'WITHSCORES');
    const out: { tripId: string; expiresAt: number }[] = [];
    for (let i = 0; i < flat.length; i += 2) out.push({ tripId: flat[i], expiresAt: Number(flat[i + 1]) });
    return out;
  }

  async hasOpenOffer(tripId: string, id: string, now: number) {
    const score = await this.r.zscore(`${this.p}cap:${id}`, tripId);
    return score !== null && Number(score) > now;
  }

  async clearTrip(tripId: string) {
    const ids = await this.offered(tripId);
    await this.endOffers(tripId, ids);
    await this.r.del(`${this.p}offered:${tripId}`, `${this.p}lock:${tripId}`);
    return ids;
  }
}

/**
 * Redis first; when Redis fails, the same call is served by process memory
 * (correct for this instance only) and `onDegraded` is called. Ownership is
 * never affected: it stays with MongoDB.
 */
export class FallbackDispatchStore implements DispatchStore {
  readonly kind = 'fallback' as const;
  readonly memory: MemoryDispatchStore;
  constructor(
    private readonly primary: DispatchStore,
    private readonly onDegraded: () => void,
    now: () => number = Date.now,
  ) {
    this.memory = new MemoryDispatchStore(now);
  }

  private async run<T>(fn: (s: DispatchStore) => Promise<T>): Promise<T> {
    try {
      return await fn(this.primary);
    } catch {
      this.onDegraded();
      return fn(this.memory);
    }
  }

  claim(t: string, o: string, ttl: number) {
    return this.run((s) => s.claim(t, o, ttl));
  }
  release(t: string, o: string) {
    return this.run((s) => s.release(t, o));
  }
  addOffers(t: string, ids: string[], exp: number, max: number) {
    return this.run((s) => s.addOffers(t, ids, exp, max));
  }
  endOffers(t: string, ids: string[]) {
    return this.run((s) => s.endOffers(t, ids));
  }
  offered(t: string) {
    return this.run((s) => s.offered(t));
  }
  openOfferCounts(ids: string[], now: number) {
    return this.run((s) => s.openOfferCounts(ids, now));
  }
  openOffersOf(id: string, now: number) {
    return this.run((s) => s.openOffersOf(id, now));
  }
  hasOpenOffer(t: string, id: string, now: number) {
    return this.run((s) => s.hasOpenOffer(t, id, now));
  }
  clearTrip(t: string) {
    return this.run((s) => s.clearTrip(t));
  }
}
