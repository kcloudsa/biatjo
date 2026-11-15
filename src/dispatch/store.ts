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
  /** Acquire the distribution lease of a trip (false = another owner holds it). Atomic. */
  claim(tripId: string, owner: string, ttlMs: number): Promise<boolean>;
  /** Extends the lease only if `owner` still holds it. Atomic. */
  renew(tripId: string, owner: string, ttlMs: number): Promise<boolean>;
  /** Deletes the lease only if `owner` holds it. Atomic. */
  release(tripId: string, owner: string): Promise<void>;
  /**
   * Records open offers, atomically per captain: a captain is added only if
   * this trip was never offered to them AND they hold fewer than
   * `maxPerCaptain` open offers. Returns the captains actually offered.
   *
   * Fencing: when `owner` is given, nothing is written unless `owner` still
   * holds the trip's lease, checked in the same atomic step; the result is
   * then `null` (lease lost: the caller must stop distributing).
   */
  addOffers(tripId: string, captainIds: string[], expiresAt: number, maxPerCaptain: number, owner?: string): Promise<string[] | null>;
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
 * Atomic offer insert (Redis). KEYS[1] = offered set of the trip, KEYS[2] = lease.
 * ARGV: capPrefix, tripId, expiresAt, now, maxPerCaptain, ttlMs, owner ('' = no fencing), ids...
 * Returns {'LOST'} when fencing fails, else {'OK', added...}.
 * Per-captain keys are derived in the script: single Redis primary only
 * (not Redis Cluster safe; see docs/dispatch-performance-remediation.md).
 */
const ADD_OFFERS_LUA = `
if ARGV[7] ~= '' and redis.call('GET', KEYS[2]) ~= ARGV[7] then return {'LOST'} end
local added = {'OK'}
for i = 8, #ARGV do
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

/** Lease acquire: set if absent, or refresh if already ours. KEYS[1] lease; ARGV owner, ttl. */
const CLAIM_LUA = `
local cur = redis.call('GET', KEYS[1])
if cur and cur ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2])
return 1
`;

/** Lease renew: only by the current owner. */
const RENEW_LUA = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
redis.call('PEXPIRE', KEYS[1], ARGV[2])
return 1
`;

/** Lease release: only by the current owner. */
const RELEASE_LUA = `
if redis.call('GET', KEYS[1]) == ARGV[1] then redis.call('DEL', KEYS[1]) end
return 1
`;

/**
 * Forget a trip atomically: close every captain's open offer for it, drop the
 * offered set and the lease. KEYS[1] offered set, KEYS[2] lease; ARGV capPrefix, tripId.
 * Returns the captains that had been offered the trip.
 */
const CLEAR_TRIP_LUA = `
local ids = redis.call('SMEMBERS', KEYS[1])
for _, id in ipairs(ids) do redis.call('ZREM', ARGV[1] .. id, ARGV[2]) end
redis.call('DEL', KEYS[1], KEYS[2])
return ids
`;

export class MemoryDispatchStore implements DispatchStore {
  readonly kind: 'memory' | 'fallback' = 'memory';
  private readonly locks = new Map<string, { owner: string; exp: number }>();
  private readonly offeredSets = new Map<string, { ids: Set<string>; exp: number }>();
  private readonly open = new Map<string, Map<string, number>>(); // captain -> trip -> expiresAt

  /**
   * @param adoptMissingLocks When true (degraded fallback for a Redis store),
   * a fenced addOffers on a trip without a lease adopts it: the in-process
   * store cannot know what Redis held. Otherwise a missing lease = lost.
   */
  constructor(
    private readonly now: () => number = Date.now,
    private readonly adoptMissingLocks = false,
  ) {}

  sizes() {
    return { locks: this.locks.size, trips: this.offeredSets.size, captains: this.open.size };
  }

  async claim(tripId: string, owner: string, ttlMs: number) {
    const l = this.locks.get(tripId);
    if (l && l.exp > this.now() && l.owner !== owner) return false;
    this.locks.set(tripId, { owner, exp: this.now() + ttlMs });
    return true;
  }

  async renew(tripId: string, owner: string, ttlMs: number) {
    const l = this.locks.get(tripId);
    if (!l || l.owner !== owner || l.exp <= this.now()) {
      if (!l && this.adoptMissingLocks) return this.claim(tripId, owner, ttlMs);
      return false;
    }
    l.exp = this.now() + ttlMs;
    return true;
  }

  async release(tripId: string, owner: string) {
    if (this.locks.get(tripId)?.owner === owner) this.locks.delete(tripId);
  }

  private holds(tripId: string, owner: string, expiresAt: number) {
    const l = this.locks.get(tripId);
    if (l && l.exp > this.now()) return l.owner === owner;
    if (!this.adoptMissingLocks) return false;
    this.locks.set(tripId, { owner, exp: Math.max(expiresAt, this.now()) + 5_000 });
    return true;
  }

  async addOffers(tripId: string, ids: string[], expiresAt: number, maxPerCaptain: number, owner?: string) {
    if (owner !== undefined && !this.holds(tripId, owner, expiresAt)) return null;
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
type Script = (...a: (string | number)[]) => Promise<any>;
type DispatchRedis = Redis & { dspAddOffers: Script; dspClaim: Script; dspRenew: Script; dspRelease: Script; dspClearTrip: Script };

export class RedisDispatchStore implements DispatchStore {
  readonly kind = 'redis' as const;
  private readonly r: DispatchRedis;
  constructor(
    redis: Redis,
    private readonly p = 'dsp:',
  ) {
    // Scripts derive per-captain keys at run time: not valid on Redis Cluster.
    if ((redis as any).isCluster) throw new Error('RedisDispatchStore requires a single Redis primary (Redis Cluster is not supported)');
    const r = redis as DispatchRedis;
    const define = (name: string, keys: number, lua: string) => {
      if (!(r as any)[name]) r.defineCommand(name, { numberOfKeys: keys, lua });
    };
    define('dspAddOffers', 2, ADD_OFFERS_LUA);
    define('dspClaim', 1, CLAIM_LUA);
    define('dspRenew', 1, RENEW_LUA);
    define('dspRelease', 1, RELEASE_LUA);
    define('dspClearTrip', 2, CLEAR_TRIP_LUA);
    this.r = r;
  }

  private lock = (tripId: string) => `${this.p}lock:${tripId}`;

  async claim(tripId: string, owner: string, ttlMs: number) {
    return Number(await this.r.dspClaim(this.lock(tripId), owner, ttlMs)) === 1;
  }

  async renew(tripId: string, owner: string, ttlMs: number) {
    return Number(await this.r.dspRenew(this.lock(tripId), owner, ttlMs)) === 1;
  }

  async release(tripId: string, owner: string) {
    await this.r.dspRelease(this.lock(tripId), owner);
  }

  async addOffers(tripId: string, ids: string[], expiresAt: number, maxPerCaptain: number, owner?: string) {
    if (!ids.length) return [];
    const res: string[] = await this.r.dspAddOffers(
      `${this.p}offered:${tripId}`,
      this.lock(tripId),
      `${this.p}cap:`,
      tripId,
      expiresAt,
      Date.now(),
      maxPerCaptain,
      TRIP_TTL_MS,
      owner ?? '',
      ...ids,
    );
    if (res[0] === 'LOST') return null;
    return res.slice(1);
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

  async clearTrip(tripId: string): Promise<string[]> {
    return this.r.dspClearTrip(`${this.p}offered:${tripId}`, this.lock(tripId), `${this.p}cap:`, tripId);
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
    this.memory = new MemoryDispatchStore(now, true);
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
  renew(t: string, o: string, ttl: number) {
    return this.run((s) => s.renew(t, o, ttl));
  }
  release(t: string, o: string) {
    return this.run((s) => s.release(t, o));
  }
  addOffers(t: string, ids: string[], exp: number, max: number, owner?: string) {
    return this.run((s) => s.addOffers(t, ids, exp, max, owner));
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
