/**
 * Search cost profile: where the Redis commands of one nearby search go.
 *
 *   BENCH_ALLOW_DESTRUCTIVE=true npx ts-node --transpile-only bench/dispatch/profileSearch.ts
 *   env: BENCH_REDIS_URL (default redis://127.0.0.1:6379/11). Only keys under a
 *        unique prefix are written and deleted; the database is never flushed.
 *
 * For each coarse resolution (0 = off, i.e. the fc0bba2 behaviour) and each
 * wave radius the dispatcher uses (3, 6, 12, 50 km, initial radius 3 km), it
 * reports fine/coarse cells read, script calls (client round trips), server
 * commands by type (INFO commandstats), H3 CPU time, store time, result size
 * and completeness, plus correctness against brute force.
 */
import Redis from 'ioredis';
import { latLngToCell } from 'h3-js';
import { haversineM } from '../../src/location/geo';
import { findNearby } from '../../src/location/nearbySearch';
import { storeOptionsFrom } from '../../src/location/runtime';
import { loadLocationConfig } from '../../src/location/config';
import { RedisLocationStore } from '../../src/location/store/RedisLocationStore';
import { assertDisposableRedis, deleteRedisPrefix, uniqueBenchPrefix } from '../../tests/support/safety';

const URL = process.env.BENCH_REDIS_URL || 'redis://127.0.0.1:6379/11';
const C: [number, number] = [32.88, 13.19];
const off = (lat: number, lng: number, n: number, e: number): [number, number] => [lat + n / 111_320, lng + e / (111_320 * Math.cos((lat * Math.PI) / 180))];

const commandStats = async (r: Redis) => {
  const m: Record<string, number> = {};
  for (const l of (await r.info('commandstats')).split('\r\n')) {
    const x = /^cmdstat_(\w+):calls=(\d+)/.exec(l);
    if (x) m[x[1]] = Number(x[2]);
  }
  return m;
};

(async () => {
  assertDisposableRedis(URL);
  const r = new Redis(URL, { enableAutoPipelining: true });
  const rows: any[] = [];
  for (const coarseRes of [0, 5, 6, 7]) {
    const P = uniqueBenchPrefix(`prof${coarseRes}`);
    const cfg = loadLocationConfig({}, { keyPrefix: P, searchCoarseResolution: coarseRes });
    const store = new RedisLocationStore(r, storeOptionsFrom(cfg), P, false);
    const now = Date.now();
    let seed = 7;
    const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    const g = () => Math.sqrt(-2 * Math.log(rnd() || 1e-9)) * Math.cos(2 * Math.PI * rnd());
    const pos: [number, number][] = [];
    for (let i = 0; i < 2000; i++) {
      const [lat, lng] = off(...C, g() * 4000, g() * 4000);
      pos.push([lat, lng]);
      await store.setOnline({ captainId: `d${i}`, lat, lng, cell: latLngToCell(lat, lng, 9), ts: now, seq: null, serverReceivedAt: now, sessionId: 'p:1' });
    }
    for (const [scenario, pickup] of [['urban', off(...C, 1000, 500)], ['sparse', off(...C, 45_000, 0)]] as const) {
      for (const radius of [3000, 6000, 12000, 50000]) {
        const s0 = await commandStats(r);
        const t = process.hrtime.bigint();
        const res = await findNearby(
          store,
          { lat: pickup[0], lng: pickup[1], radiusM: radius, initialRadiusM: 3000, limit: 50, availableOnly: true },
          { h3Resolution: 9, staleAfterMs: 30000, now: Date.now(), coarseResolution: coarseRes, fineCellBudget: cfg.searchFineCellBudget, maxCells: Infinity },
        );
        const ms = Number(process.hrtime.bigint() - t) / 1e6;
        const s1 = await commandStats(r);
        const d = (k: string) => (s1[k] || 0) - (s0[k] || 0);
        // brute force: nearest 50 within the radius that the search covered
        const brute = pos
          .map((p, i) => ({ id: `d${i}`, dist: haversineM(pickup[0], pickup[1], p[0], p[1]) }))
          .filter((x) => x.dist <= res.searchedRadiusM)
          .sort((a, b) => a.dist - b.dist)
          .slice(0, 50)
          .map((x) => x.id);
        rows.push({
          coarseRes,
          scenario,
          radiusKm: radius / 1000,
          fineCells: res.stats.fineCells,
          coarseCells: res.stats.coarseCells,
          scriptCalls: res.stats.storeCalls,
          serverCmds: { evalsha: d('evalsha'), smembers: d('smembers'), hmget: d('hmget'), srem: d('srem') },
          found: res.captains.length,
          matchesBruteForce: JSON.stringify(res.captains.map((c) => c.captainId)) === JSON.stringify(brute),
          complete: res.complete,
          h3Ms: res.stats.h3Ms,
          storeMs: res.stats.storeMs,
          totalMs: Math.round(ms * 10) / 10,
        });
        console.log(JSON.stringify(rows[rows.length - 1])); // eslint-disable-line no-console
      }
    }
    await deleteRedisPrefix(r, P);
  }
  if (process.env.BENCH_OUT) require('fs').writeFileSync(process.env.BENCH_OUT, JSON.stringify(rows, null, 2));
  r.disconnect();
})().catch((e) => {
  console.error(e); // eslint-disable-line no-console
  process.exit(1);
});
