/**
 * The same behaviour contract, run against the in-memory store and the Redis
 * store (Lua). Redis cases are skipped when TEST_REDIS_URL is not reachable.
 */
import type Redis from 'ioredis';
import { findNearby } from '../../src/location/nearbySearch';
import { haversineM } from '../../src/location/geo';
import { storeOptionsFrom } from '../../src/location/runtime';
import type { LocationStore } from '../../src/location/store/LocationStore';
import { MemoryLocationStore } from '../../src/location/store/MemoryLocationStore';
import { RedisLocationStore } from '../../src/location/store/RedisLocationStore';
import { deleteByPrefix, makeFix, offset, rng, testConfig, tryRedis, uniquePrefix } from './helpers';
import { itInfra } from '../support/infra';

const cfg = testConfig();
const opts = storeOptionsFrom(cfg);
const BASE: [number, number] = [31.95, 35.91];
const T0 = 1_800_000_000_000;

let redis: Redis | null = null;
const prefixes: string[] = [];

beforeAll(async () => {
  redis = await tryRedis();
});
afterAll(async () => {
  if (redis) {
    for (const p of prefixes) await deleteByPrefix(redis, p);
    redis.disconnect();
  }
});

type Factory = () => LocationStore | null;
const factories: [string, Factory][] = [
  ['memory', () => new MemoryLocationStore(opts)],
  [
    'redis',
    () => {
      if (!redis) return null;
      const p = uniquePrefix('contract');
      prefixes.push(p);
      return new RedisLocationStore(redis, opts, p, false);
    },
  ],
];

describe.each(factories)('%s store', (name, factory) => {
  let store: LocationStore;
  const run = (title: string, fn: () => Promise<void>) =>
    itInfra(name === 'redis' ? ['redis'] : [], title, async () => {
      store = factory()!;
      await fn();
    });

  const inCell = async (cell: string, minRts = 0, availableOnly = false) =>
    (await store.readCells([cell], minRts, availableOnly)).candidates.map((c) => c.captainId);

  run('rejects updates without state or while offline', async () => {
    expect((await store.update(makeFix('c1', ...BASE, T0))).outcome).toBe('NO_STATE');
    await store.setOnline(makeFix('c1', ...BASE, T0));
    await store.setOffline('c1');
    expect((await store.update(makeFix('c1', ...BASE, T0 + 1000))).outcome).toBe('NOT_ONLINE');
  });

  run('orders by seq within a session and by timestamp across sessions', async () => {
    await store.setOnline(makeFix('c1', ...BASE, T0, { seq: 1 }));
    expect((await store.update(makeFix('c1', ...BASE, T0 + 1000, { seq: 2 }))).outcome).toBe('OK');
    expect((await store.update(makeFix('c1', ...BASE, T0 + 2000, { seq: 2 }))).outcome).toBe('DUPLICATE');
    expect((await store.update(makeFix('c1', ...BASE, T0 + 3000, { seq: 1 }))).outcome).toBe('STALE');
    // app restarted: new session, seq starts again at 1 but time moved on
    expect((await store.update(makeFix('c1', ...BASE, T0 + 4000, { seq: 1, sessionId: 'i1:s2' }))).outcome).toBe('OK');
    // delayed packet from the old session (older device time)
    expect((await store.update(makeFix('c1', ...BASE, T0 + 3500, { seq: 3, sessionId: 'i1:s1' }))).outcome).toBe('STALE');
    // no seq: timestamp ordering
    expect((await store.update(makeFix('c1', ...BASE, T0 + 4000, { sessionId: 'i1:s3' }))).outcome).toBe('DUPLICATE');
    expect((await store.update(makeFix('c1', ...BASE, T0 + 3999, { sessionId: 'i1:s3' }))).outcome).toBe('STALE');
    const rec = await store.get('c1');
    expect(rec?.lastUpdateAt).toBe(T0 + 4000);
  });

  run('rejects implausible jumps but tolerates GPS jitter and recovers after repeated fixes', async () => {
    await store.setOnline(makeFix('c1', ...BASE, T0));
    const jitter = offset(...BASE, 100, 0); // 100 m in 1 s: under gpsJitterM
    expect((await store.update(makeFix('c1', ...jitter, T0 + 1000))).outcome).toBe('OK');
    const far = offset(...BASE, 20_000, 0); // 20 km in 1 s
    expect((await store.update(makeFix('c1', ...far, T0 + 2000))).outcome).toBe('IMPLAUSIBLE');
    expect((await store.update(makeFix('c1', ...far, T0 + 3000))).outcome).toBe('IMPLAUSIBLE');
    // third consecutive fix at the new place: accepted (the old fix was the bad one)
    expect((await store.update(makeFix('c1', ...far, T0 + 4000))).outcome).toBe('OK');
    const driving = offset(...far, 25, 0); // 25 m/s
    expect((await store.update(makeFix('c1', ...driving, T0 + 5000))).outcome).toBe('OK');
  });

  run('moves a captain between cells atomically', async () => {
    const a = makeFix('c1', ...BASE, T0);
    await store.setOnline(a);
    // walk east until the cell changes
    let b = a;
    for (let m = 50; b.cell === a.cell; m += 50) b = makeFix('c1', ...offset(...BASE, 0, m), T0 + m * 100);
    const res = await store.update(b);
    expect(res.outcome).toBe('OK');
    expect(res.previousCell).toBe(a.cell);
    expect(await inCell(a.cell)).toEqual([]);
    expect(await inCell(b.cell)).toEqual(['c1']);
    expect((await store.get('c1'))?.cell).toBe(b.cell);
  });

  run('keeps several captains in the same cell', async () => {
    for (let i = 0; i < 25; i++) await store.setOnline(makeFix(`c${i}`, ...offset(...BASE, i, i), T0));
    const cell = makeFix('x', ...BASE, T0).cell;
    expect((await inCell(cell)).sort()).toEqual(Array.from({ length: 25 }, (_, i) => `c${i}`).sort());
  });

  run('unindexes only when the last live session ends, re-indexes on the next fix', async () => {
    const f = makeFix('c1', ...BASE, T0, { sessionId: 'i1:A' });
    await store.setOnline(f);
    await store.update(makeFix('c1', ...BASE, T0 + 1000, { sessionId: 'i1:B' }));
    expect(await store.endSession('c1', 'i1:A', T0 + 1500)).toBe(1);
    expect(await inCell(f.cell)).toEqual(['c1']);
    expect(await store.endSession('c1', 'i1:B', T0 + 2000)).toBe(0);
    expect(await inCell(f.cell)).toEqual([]);
    expect((await store.get('c1'))?.duty).toBe('online'); // disconnect is not "offline"
    expect((await store.update(makeFix('c1', ...BASE, T0 + 3000, { sessionId: 'i1:C' }))).outcome).toBe('OK');
    expect(await inCell(f.cell)).toEqual(['c1']);
  });

  run('a session that stopped sending GPS does not keep the captain indexed', async () => {
    await store.setOnline(makeFix('c1', ...BASE, T0, { sessionId: 'i1:A' }));
    await store.update(makeFix('c1', ...BASE, T0 + 1000, { sessionId: 'i1:B' }));
    // session A silent for longer than sessionTtlMs, then B disconnects
    const later = T0 + 1000 + cfg.sessionTtlMs + 1;
    expect(await store.endSession('c1', 'i1:B', later)).toBe(0);
  });

  run('sweeps stale captains out of the index and long-silent ones offline', async () => {
    await store.setOnline(makeFix('fresh', ...BASE, T0));
    await store.setOnline(makeFix('stale', ...BASE, T0 - cfg.staleAfterMs - 1));
    await store.setOnline(makeFix('gone', ...BASE, T0 - cfg.offlineAfterMs - 1));
    const res = await store.sweep(T0);
    expect(res.unindexed).toEqual(['stale']);
    expect(res.offlined).toEqual(['gone']);
    const cell = makeFix('x', ...BASE, T0).cell;
    expect(await inCell(cell)).toEqual(['fresh']);
    expect((await store.get('gone'))?.duty).toBe('offline');
    expect((await store.get('stale'))?.duty).toBe('online');
    // idempotent
    expect(await store.sweep(T0)).toEqual({ unindexed: [], offlined: [] });
  });

  run('filters by availability and freshness', async () => {
    await store.setOnline(makeFix('a', ...BASE, T0));
    await store.setOnline(makeFix('b', ...BASE, T0));
    await store.setOnline(makeFix('old', ...BASE, T0 - 60_000));
    expect(await store.setAvailability('b', 'on_trip')).toBe(true);
    expect(await store.setAvailability('nobody', 'reserved')).toBe(false);
    const cell = makeFix('x', ...BASE, T0).cell;
    expect((await inCell(cell, T0 - 30_000, true)).sort()).toEqual(['a']);
    expect((await inCell(cell, T0 - 30_000, false)).sort()).toEqual(['a', 'b']);
  });

  run('concurrent updates from two sockets of one captain keep the newest fix and one cell', async () => {
    await store.setOnline(makeFix('c1', ...BASE, T0, { sessionId: 'i1:A' }));
    const r = rng(7);
    const fixes = Array.from({ length: 300 }, (_, i) => {
      const p = offset(...BASE, i * 10, 0); // 10 m per 1 s: plausible
      return makeFix('c1', ...p, T0 + (i + 1) * 1000, { sessionId: r() < 0.5 ? 'i1:A' : 'i2:B' });
    });
    const shuffled = [...fixes].sort(() => r() - 0.5);
    await Promise.all(shuffled.map((f) => store.update(f)));
    const rec = await store.get('c1');
    const last = fixes[fixes.length - 1];
    expect(rec?.lastUpdateAt).toBe(last.ts);
    expect(rec?.cell).toBe(last.cell);
    const cells = new Set(fixes.map((f) => f.cell));
    const members = await store.readCells([...cells], 0, false);
    expect(members.candidates.map((c) => c.captainId)).toEqual(['c1']);
  });

  run('nearby search matches brute force across cell boundaries', async () => {
    const r = rng(42);
    const all: { id: string; lat: number; lng: number }[] = [];
    for (let i = 0; i < 400; i++) {
      const dist = 6000 * Math.sqrt(r());
      const ang = r() * 2 * Math.PI;
      const [lat, lng] = offset(...BASE, dist * Math.cos(ang), dist * Math.sin(ang));
      all.push({ id: `d${i}`, lat, lng });
      await store.setOnline(makeFix(`d${i}`, lat, lng, T0));
    }
    for (let q = 0; q < 20; q++) {
      const [qLat, qLng] = offset(...BASE, (r() - 0.5) * 4000, (r() - 0.5) * 4000);
      const radiusM = 500 + r() * 2500;
      const res = await findNearby(store, { lat: qLat, lng: qLng, radiusM, limit: 1000, availableOnly: false }, {
        h3Resolution: cfg.h3Resolution,
        staleAfterMs: cfg.staleAfterMs,
        now: T0,
      });
      const expected = all
        .map((d) => ({ id: d.id, dist: haversineM(qLat, qLng, d.lat, d.lng) }))
        .filter((d) => d.dist <= radiusM)
        .sort((a, b) => a.dist - b.dist)
        .map((d) => d.id);
      expect(res.captains.map((c) => c.captainId)).toEqual(expected);
      // nearest-k with expansion returns the true k nearest
      const k = await findNearby(store, { lat: qLat, lng: qLng, radiusM: 6000, initialRadiusM: 200, limit: 5, availableOnly: false }, {
        h3Resolution: cfg.h3Resolution,
        staleAfterMs: cfg.staleAfterMs,
        now: T0,
      });
      const nearest5 = all
        .map((d) => ({ id: d.id, dist: haversineM(qLat, qLng, d.lat, d.lng) }))
        .sort((a, b) => a.dist - b.dist)
        .slice(0, 5)
        .map((d) => d.id);
      expect(k.captains.map((c) => c.captainId)).toEqual(nearest5);
    }
  });
});

describe('redis store self-healing', () => {
  itInfra(['redis'], 'removes dangling cell memberships during search', async () => {
    if (!redis) throw new Error('Redis client not connected');
    const p = uniquePrefix('heal');
    prefixes.push(p);
    const store = new RedisLocationStore(redis, opts, p, false);
    const f = makeFix('real', ...BASE, T0);
    await store.setOnline(f);
    await redis.sadd(`${p}c:${f.cell}`, 'ghost'); // record never existed / expired
    const res = await store.readCells([f.cell], 0, false);
    expect(res.candidates.map((c) => c.captainId)).toEqual(['real']);
    expect(await redis.sismember(`${p}c:${f.cell}`, 'ghost')).toBe(0);
  });
});
